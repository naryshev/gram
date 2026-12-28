import {
  EnvelopeKind,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
  buildRevocationText,
} from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateAccountKey,
  generateDevice,
  issueAccess,
  setupApi,
  signWalletText,
} from "./helpers.js";
import { rateLimiter, RateLimiter } from "../src/rate-limit.js";
import { resetChunkIndex } from "../src/relay/cache.js";

function mlsAppEnvelope(): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: new Uint8Array([1, 2, 3, 4]),
    }),
  );
}

describe("PR #10 review regressions", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function linkedDevice() {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    const prep = prepared.json() as { template: string; inboxTopic: string };
    const registered = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);
    const regBody = registered.json() as { inboxTopic?: string };
    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: (await import("./helpers.js")).signAuthText(device.secretKey, issued.text),
      },
    });
    return {
      account,
      wallet,
      device,
      tokens: token.json() as { access: string; refresh: string },
      inboxTopic: regBody.inboxTopic ?? prep.inboxTopic,
      template: prep.template,
      registerBody: registered.json() as { sequence: number },
    };
  }

  it("B1 authorizes topic reads and serves cached chunks after an in-memory reset", async () => {
    const owner = await linkedDevice();
    const malloryAccount = `0.0.${Date.now()}91`;
    const mallory = generateDevice();
    const malloryTokens = await issueAccess(api(), malloryAccount, mallory);
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { kind: "conversation" },
    });
    const topicId = (created.json() as { topicId: string }).topicId;
    await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { envelope: mlsAppEnvelope() },
    });

    const denied = await api().app.inject({
      method: "GET",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${malloryTokens.access}` },
    });
    expect(denied.statusCode).toBe(403);

    const inboxDenied = await api().app.inject({
      method: "GET",
      url: `/v1/topics/${owner.inboxTopic}/messages`,
      headers: { authorization: `Bearer ${malloryTokens.access}` },
    });
    expect(inboxDenied.statusCode).toBe(403);

    const unknown = await api().app.inject({
      method: "GET",
      url: "/v1/topics/0.0.999999/messages",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(unknown.statusCode).toBe(404);

    resetChunkIndex();
    const allowed = await api().app.inject({
      method: "GET",
      url: `/v1/topics/${topicId}/messages?after=0&limit=10`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect((allowed.json() as { messages: unknown[] }).messages.length).toBeGreaterThan(0);
  });

  it("B2 issues single-use WS tickets, rejects raw JWTs, and evicts revoked or removed members", async () => {
    const owner = await linkedDevice();
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { kind: "conversation" },
    });
    const topicId = (created.json() as { topicId: string; conversationId: string }).topicId;
    const conversationId = (created.json() as { conversationId: string }).conversationId;

    await api().app.listen({ port: 0, host: "127.0.0.1" });
    const address = api().app.server.address();
    if (!address || typeof address === "string") throw new Error("no listen address");

    const jwtWs = new WebSocket(`ws://127.0.0.1:${address.port}/v1/ws?ticket=${owner.tokens.access}`);
    const jwtClosed = await new Promise<number>((resolve) => {
      jwtWs.addEventListener("close", (event) => resolve(event.code));
    });
    expect(jwtClosed).toBe(4401);

    const ticketRes = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    const ticket = (ticketRes.json() as { ticket: string }).ticket;
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v1/ws?ticket=${ticket}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });
    const reuse = new WebSocket(`ws://127.0.0.1:${address.port}/v1/ws?ticket=${ticket}`);
    const reuseClosed = await new Promise<number>((resolve) => {
      reuse.addEventListener("close", (event) => resolve(event.code));
    });
    expect(reuseClosed).toBe(4401);

    const malloryAccount = `0.0.${Date.now()}92`;
    const malloryTokens = await issueAccess(api(), malloryAccount, generateDevice());
    const malloryTicket = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${malloryTokens.access}` },
    });
    const malloryWs = new WebSocket(
      `ws://127.0.0.1:${address.port}/v1/ws?ticket=${(malloryTicket.json() as { ticket: string }).ticket}`,
    );
    await new Promise<void>((resolve, reject) => {
      malloryWs.addEventListener("open", () => resolve());
      malloryWs.addEventListener("error", () => reject(new Error("ws error")));
    });
    const forbidden = new Promise<string>((resolve) => {
      malloryWs.addEventListener("message", (event) => resolve(String(event.data)));
    });
    malloryWs.send(JSON.stringify({ sub: [topicId] }));
    expect(await forbidden).toMatch(/FORBIDDEN|unauthorized/);
    malloryWs.close();

    const subscribed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("sub timeout")), 1000);
      ws.addEventListener("message", (event) => {
        if ((JSON.parse(String(event.data)) as { type?: string }).type === "sub") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    ws.send(JSON.stringify({ sub: [topicId] }));
    await subscribed;

    const memberAccount = `0.0.${Date.now()}93`;
    const memberTokens = await issueAccess(api(), memberAccount, generateDevice());
    await api().app.inject({
      method: "PUT",
      url: `/v1/conversations/${conversationId}/acl`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { add: [memberAccount], remove: [], sig: encodeBase64Url(new Uint8Array(64).fill(1)) },
    });
    const memberTicket = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${memberTokens.access}` },
    });
    const memberWs = new WebSocket(
      `ws://127.0.0.1:${address.port}/v1/ws?ticket=${(memberTicket.json() as { ticket: string }).ticket}`,
    );
    const memberReceived: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
      memberWs.addEventListener("open", () => resolve());
      memberWs.addEventListener("error", () => reject(new Error("ws error")));
    });
    const memberSub = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("member sub timeout")), 1000);
      memberWs.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as { type?: string };
        memberReceived.push(parsed);
        if (parsed.type === "sub") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    memberWs.send(JSON.stringify({ sub: [topicId] }));
    await memberSub;
    await api().app.inject({
      method: "PUT",
      url: `/v1/conversations/${conversationId}/acl`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { add: [], remove: [memberAccount], sig: encodeBase64Url(new Uint8Array(64).fill(1)) },
    });
    await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { envelope: mlsAppEnvelope() },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(memberReceived.some((item) => (item as { type?: string }).type === "msg")).toBe(false);
    memberWs.close();

    const revokeText = buildRevocationText({
      network: "mainnet",
      account: owner.account,
      deviceId: owner.device.deviceId,
      deviceSigningKeyHex: Buffer.from(owner.device.publicKey).toString("hex"),
      dirTopic: api().runtime.directoryTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "1a2b3c4d5e6f70819f2c1d0e5a7b4c3d",
    });
    const closed = new Promise<number>((resolve) => {
      ws.addEventListener("close", (event) => resolve(event.code));
    });
    await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke",
      payload: {
        envelope: encodeBase64Url(
          encodeEnvelope({
            ver: 1,
            kind: EnvelopeKind.KEY_REVOKE,
            offchain: false,
            body: encodeKeyRevokeBody({
              v: 1,
              by: "wallet",
              kt: "ed25519",
              text: revokeText,
              sig: signWalletText(owner.wallet.secretKey, revokeText),
            }),
          }),
        ),
      },
    });
    expect(await closed).toBe(4401);
  });

  it("B3 scopes idempotency keys and claims them before HCS submit", async () => {
    rateLimiter.reset();
    const aliceAccount = `0.0.${Date.now()}94`;
    const bobAccount = `0.0.${Date.now()}95`;
    const alice = await issueAccess(api(), aliceAccount, generateDevice());
    const bob = await issueAccess(api(), bobAccount, generateDevice());
    const aliceTopic = (
      await api().app.inject({
        method: "POST",
        url: "/v1/topics",
        headers: { authorization: `Bearer ${alice.access}` },
        payload: { kind: "conversation" },
      })
    ).json() as { topicId: string };
    const bobTopic = (
      await api().app.inject({
        method: "POST",
        url: "/v1/topics",
        headers: { authorization: `Bearer ${bob.access}` },
        payload: { kind: "conversation" },
      })
    ).json() as { topicId: string };

    const first = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${aliceTopic.topicId}/messages`,
      headers: { authorization: `Bearer ${alice.access}`, "idempotency-key": "shared-key" },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(first.statusCode).toBe(200);

    const stolen = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${aliceTopic.topicId}/messages`,
      headers: { authorization: `Bearer ${bob.access}`, "idempotency-key": "shared-key" },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(stolen.statusCode).toBe(403);

    const bobOwn = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${bobTopic.topicId}/messages`,
      headers: { authorization: `Bearer ${bob.access}`, "idempotency-key": "shared-key" },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(bobOwn.statusCode).toBe(200);
    expect(bobOwn.json()).not.toEqual(first.json());

    const before = api().fakeRelay.ledger.rawChunks(aliceTopic.topicId).length;
    const [one, two] = await Promise.all([
      api().app.inject({
        method: "POST",
        url: `/v1/topics/${aliceTopic.topicId}/messages`,
        headers: { authorization: `Bearer ${alice.access}`, "idempotency-key": "race-key" },
        payload: { envelope: mlsAppEnvelope() },
      }),
      api().app.inject({
        method: "POST",
        url: `/v1/topics/${aliceTopic.topicId}/messages`,
        headers: { authorization: `Bearer ${alice.access}`, "idempotency-key": "race-key" },
        payload: { envelope: mlsAppEnvelope() },
      }),
    ]);
    expect(one.statusCode).toBe(200);
    expect(two.statusCode).toBe(200);
    expect(one.json()).toEqual(two.json());
    expect(api().fakeRelay.ledger.rawChunks(aliceTopic.topicId).length).toBe(before + 1);
  });

  it("B4 rate-limits sponsored creates, rejects 0x peers, and skips duplicate KEY_BINDING submits", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}96`;
    const tokens = await issueAccess(api(), account, generateDevice());
    const evm = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { kind: "dm", peer: "0x0000000000000000000000000000000000000001" },
    });
    expect(evm.statusCode).toBe(400);

    let last = 0;
    for (let i = 0; i < 11; i++) {
      const created = await api().app.inject({
        method: "POST",
        url: "/v1/topics",
        headers: { authorization: `Bearer ${tokens.access}` },
        payload: { kind: "conversation" },
      });
      last = created.statusCode;
    }
    expect(last).toBe(429);

    const linked = await linkedDevice();
    const before = api().fakeRelay.ledger.rawChunks(api().runtime.directoryTopic).length;
    const replay = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: linked.template,
        sig: signWalletText(linked.wallet.secretKey, linked.template),
        keyType: "ed25519",
      },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { sequence: number }).sequence).toBe(linked.registerBody.sequence);
    expect(api().fakeRelay.ledger.rawChunks(api().runtime.directoryTopic).length).toBe(before);

    rateLimiter.reset();
    let registerStatus = 0;
    const dummySig = encodeBase64Url(new Uint8Array(64).fill(7));
    for (let i = 0; i < 11; i++) {
      const response = await api().app.inject({
        method: "POST",
        url: "/v1/devices/register",
        payload: { text: "nope", sig: dummySig, keyType: "ed25519" },
      });
      registerStatus = response.statusCode;
    }
    expect(registerStatus).toBe(429);
  });

  it("B5 requires conversation ACL for invites, enforces maxUses atomically, and protects owner", async () => {
    rateLimiter.reset();
    const ownerAccount = `0.0.${Date.now()}97`;
    const ownerTokens = await issueAccess(api(), ownerAccount, generateDevice());
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { kind: "conversation" },
    });
    const conversationId = (created.json() as { conversationId: string }).conversationId;
    const malloryTokens = await issueAccess(api(), `0.0.${Date.now()}98`, generateDevice());
    const stolen = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${malloryTokens.access}` },
      payload: { conversationId },
    });
    expect(stolen.statusCode).toBe(403);

    const invite = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { conversationId, maxUses: 1 },
    });
    const code = (invite.json() as { code: string }).code;
    const joinerA = await issueAccess(api(), `0.0.${Date.now()}981`, generateDevice());
    const joinerB = await issueAccess(api(), `0.0.${Date.now()}982`, generateDevice());
    const joins = await Promise.all([
      api().app.inject({
        method: "POST",
        url: `/v1/invites/${code}/join`,
        headers: { authorization: `Bearer ${joinerA.access}` },
      }),
      api().app.inject({
        method: "POST",
        url: `/v1/invites/${code}/join`,
        headers: { authorization: `Bearer ${joinerB.access}` },
      }),
    ]);
    expect(joins.filter((item) => item.statusCode === 200)).toHaveLength(1);
    expect(joins.filter((item) => item.statusCode === 410)).toHaveLength(1);

    const server = await api().app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { name: "Ops" },
    });
    const serverId = (server.json() as { id: string }).id;
    const adminAccount = `0.0.${Date.now()}99`;
    await issueAccess(api(), adminAccount, generateDevice());
    await api().app.inject({
      method: "PUT",
      url: `/v1/servers/${serverId}/members/${adminAccount}/role`,
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { role: "admin" },
    });
    const adminTokens = await issueAccess(api(), adminAccount, generateDevice());
    // re-issue after role assignment uses existing device from first insert; issueAccess inserts again
    const promote = await api().app.inject({
      method: "PUT",
      url: `/v1/servers/${serverId}/members/${adminAccount}/role`,
      headers: { authorization: `Bearer ${adminTokens.access}` },
      payload: { role: "owner" },
    });
    expect(promote.statusCode).toBe(403);
    const demote = await api().app.inject({
      method: "PUT",
      url: `/v1/servers/${serverId}/members/${ownerAccount}/role`,
      headers: { authorization: `Bearer ${adminTokens.access}` },
      payload: { role: "member" },
    });
    expect(demote.statusCode).toBe(403);
  });

  it("B6 enforces blob quota atomically and rate-limits presign", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}100`;
    const tokens = await issueAccess(api(), account, generateDevice());
    const sha256 = encodeBase64Url(new Uint8Array(32).fill(4));
    const original = api().config.blobDailyQuotaBytes;
    api().config.blobDailyQuotaBytes = 2500;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        api().app.inject({
          method: "POST",
          url: "/v1/blobs/presign-upload",
          headers: { authorization: `Bearer ${tokens.access}` },
          payload: { size: 1000, sha256, purpose: "mls" },
        }),
      ),
    );
    api().config.blobDailyQuotaBytes = original;
    expect(results.filter((item) => item.statusCode === 200).length).toBeLessThanOrEqual(2);
    expect(results.some((item) => item.statusCode === 429)).toBe(true);

    rateLimiter.reset();
    let last = 0;
    for (let i = 0; i < 31; i++) {
      const response = await api().app.inject({
        method: "POST",
        url: "/v1/blobs",
        headers: { authorization: `Bearer ${tokens.access}` },
        payload: { size: 1, sha256, purpose: "mls" },
      });
      last = response.statusCode;
    }
    expect(last).toBe(429);
  });

  it("nits: claim rate limit and expired bucket pruning", async () => {
    const limiter = new RateLimiter();
    limiter.hit("short", 2, 5);
    expect(limiter.size()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    limiter.prune();
    expect(limiter.size()).toBe(0);

    rateLimiter.reset();
    const account = `0.0.${Date.now()}101`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: {
        packages: [encodeBase64Url(new Uint8Array(16).fill(3))],
        lastResort: true,
      },
    });
    let last = 0;
    for (let i = 0; i < 121; i++) {
      const response = await api().app.inject({
        method: "POST",
        url: "/v1/keypackages/claim",
        headers: { authorization: `Bearer ${tokens.access}` },
        payload: { account, deviceId: device.deviceId },
      });
      last = response.statusCode;
    }
    expect(last).toBe(429);
  });
});
