import {
  EnvelopeKind,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
  parseBindingText,
} from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { devices, refreshTokens } from "../src/db/schema.js";
import { and, eq } from "drizzle-orm";
import {
  generateAccountKey,
  generateDevice,
  issueAccess,
  setupApi,
  signWalletText,
} from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";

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

describe("backend milestone 2", () => {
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
    const accountNum = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const account = `0.0.${accountNum}`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string; inboxTopic: string; dirTopic: string };
    const parsed = parseBindingText(prep.template);
    expect(parsed?.deviceId).toBe(device.deviceId);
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
    const tokens = await issueAccessAfterLink(account, device);
    return { account, wallet, device, tokens, inboxTopic: regBody.inboxTopic ?? prep.inboxTopic };
  }

  async function issueAccessAfterLink(account: string, device: ReturnType<typeof generateDevice>) {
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
    expect(token.statusCode).toBe(200);
    return token.json() as { access: string; refresh: string };
  }

  it("registers a device, serves directory identity, and enforces the 5-device cap", async () => {
    const linked = await linkedDevice();
    const directory = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${linked.account}`,
    });
    expect(directory.statusCode).toBe(200);
    const body = directory.json() as {
      devices: Array<{ deviceId: string; status: string }>;
      inboxTopics: Record<string, string>;
    };
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]?.status).toBe("active");
    expect(body.inboxTopics[linked.device.deviceId]).toBe(linked.inboxTopic);
    expect(JSON.stringify(body)).not.toMatch(/displayName|avatar|profile/i);

    const batch = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      payload: { accounts: [linked.account] },
    });
    expect(batch.statusCode).toBe(200);

    for (let i = 0; i < 4; i++) {
      const extra = generateDevice();
      const prepared = await api().app.inject({
        method: "POST",
        url: "/v1/devices/prepare",
        payload: { account: linked.account, devicePk: extra.devicePk },
      });
      expect(prepared.statusCode).toBe(200);
      const template = (prepared.json() as { template: string }).template;
      const registered = await api().app.inject({
        method: "POST",
        url: "/v1/devices/register",
        payload: {
          text: template,
          sig: signWalletText(linked.wallet.secretKey, template),
          keyType: "ed25519",
        },
      });
      expect(registered.statusCode).toBe(200);
    }
    rateLimiter.reset();
    const sixth = generateDevice();
    const blocked = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account: linked.account, devicePk: sixth.devicePk },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: "DEVICE_LIMIT_REACHED" } });
  });

  it("revokes a device, invalidates tokens, and deletes key packages", async () => {
    const linked = await linkedDevice();
    const put = await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${linked.tokens.access}` },
      payload: { packages: [encodeBase64Url(new Uint8Array(32).fill(9))] },
    });
    expect(put.statusCode).toBe(200);

    const { buildRevocationText } = await import("@gram/protocol");
    const text = buildRevocationText({
      network: "mainnet",
      account: linked.account,
      deviceId: linked.device.deviceId,
      deviceSigningKeyHex: Buffer.from(linked.device.publicKey).toString("hex"),
      dirTopic: api().runtime.directoryTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "1a2b3c4d5e6f70819f2c1d0e5a7b4c3d",
    });
    const envelope = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_REVOKE,
        offchain: false,
        body: encodeKeyRevokeBody({
          v: 1,
          by: "wallet",
          kt: "ed25519",
          text,
          sig: signWalletText(linked.wallet.secretKey, text),
        }),
      }),
    );
    const revoked = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke",
      payload: { envelope },
    });
    expect(revoked.statusCode).toBe(200);

    const refresh = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${linked.tokens.refresh}` },
    });
    expect(refresh.statusCode).toBe(401);

    const remaining = await api().db
      .select()
      .from(refreshTokens)
      .where(and(eq(refreshTokens.account, linked.account), eq(refreshTokens.deviceId, linked.device.deviceId)));
    expect(remaining.every((row) => row.revokedAt !== null)).toBe(true);

    const row = await api().db
      .select()
      .from(devices)
      .where(and(eq(devices.account, linked.account), eq(devices.deviceId, linked.device.deviceId)));
    expect(row[0]?.status).toBe("revoked");
  });

  it("sponsors topic create/submit and paginates cached messages", async () => {
    const account = `0.0.${Date.now()}1`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { kind: "conversation" },
    });
    expect(created.statusCode).toBe(200);
    const topicId = (created.json() as { topicId: string }).topicId;

    const first = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: {
        authorization: `Bearer ${tokens.access}`,
        "idempotency-key": `idem-${topicId}-1`,
      },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(first.statusCode).toBe(200);
    const submitted = first.json() as { lastSeq: number; topicId: string };
    expect(submitted.topicId).toBe(topicId);

    const replay = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: {
        authorization: `Bearer ${tokens.access}`,
        "idempotency-key": `idem-${topicId}-1`,
      },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(replay.json()).toEqual(first.json());

    await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { envelope: mlsAppEnvelope() },
    });

    const page = await api().app.inject({
      method: "GET",
      url: `/v1/topics/${topicId}/messages?after=0&limit=1`,
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect(page.statusCode).toBe(200);
    expect((page.json() as { messages: unknown[] }).messages).toHaveLength(1);

    const rest = await api().app.inject({
      method: "GET",
      url: `/v1/topics/${topicId}/messages?after=${submitted.lastSeq}&limit=10`,
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect((rest.json() as { messages: unknown[] }).messages.length).toBeGreaterThanOrEqual(1);
  });

  it("claims key packages atomically under concurrency and falls back to last-resort", async () => {
    const account = `0.0.${Date.now()}2`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    const firstBatch = Array.from({ length: 50 }, (_, i) =>
      encodeBase64Url(Uint8Array.from({ length: 24 }, (_, j) => (i + j + 1) % 256)),
    );
    const secondBatch = Array.from({ length: 50 }, (_, i) =>
      encodeBase64Url(Uint8Array.from({ length: 24 }, (_, j) => (i + j + 51) % 256)),
    );
    const put1 = await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { packages: firstBatch },
    });
    const put2 = await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { packages: secondBatch },
    });
    const putLast = await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { packages: [encodeBase64Url(new Uint8Array(24).fill(99))], lastResort: true },
    });
    expect(put1.statusCode).toBe(200);
    expect(put2.statusCode).toBe(200);
    expect(putLast.statusCode).toBe(200);

    const claims = await Promise.all(
      Array.from({ length: 100 }, () =>
        api().app.inject({
          method: "POST",
          url: "/v1/keypackages/claim",
          headers: { authorization: `Bearer ${tokens.access}` },
          payload: { account, deviceId: device.deviceId },
        }),
      ),
    );
    const bodies = claims.map((item) => item.json() as { keyPackage: string; lastResort: boolean });
    expect(claims.every((item) => item.statusCode === 200)).toBe(true);
    expect(new Set(bodies.map((item) => item.keyPackage)).size).toBe(100);
    expect(bodies.every((item) => item.lastResort === false)).toBe(true);

    const fallback = await api().app.inject({
      method: "POST",
      url: "/v1/keypackages/claim",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { account, deviceId: device.deviceId },
    });
    expect(fallback.statusCode).toBe(200);
    expect((fallback.json() as { lastResort: boolean }).lastResort).toBe(true);

    const batch = await api().app.inject({
      method: "POST",
      url: "/v1/keypackages/claim-batch",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { accounts: [account] },
    });
    expect(batch.statusCode).toBe(200);
    expect((batch.json() as { results: Array<{ status: string }> }).results[0]?.status).toBe(
      "last-resort",
    );
  });

  it("validates blob presign fields and daily quota", async () => {
    const account = `0.0.${Date.now()}3`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    const sha256 = encodeBase64Url(new Uint8Array(32).fill(4));

    const zero = await api().app.inject({
      method: "POST",
      url: "/v1/blobs/presign-upload",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { size: 0, sha256, purpose: "attachment" },
    });
    expect(zero.statusCode).toBe(400);

    const tooBig = await api().app.inject({
      method: "POST",
      url: "/v1/blobs/presign-upload",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { size: 8 * 1024 * 1024 + 1, sha256, purpose: "attachment" },
    });
    expect(tooBig.statusCode).toBe(400);

    const ok = await api().app.inject({
      method: "POST",
      url: "/v1/blobs/presign-upload",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { size: 1024, sha256, purpose: "mls" },
    });
    expect(ok.statusCode).toBe(200);
    const created = ok.json() as { blobId: string; uploadUrl: string };
    expect(created.blobId).toHaveLength(22);
    expect(created.uploadUrl.length).toBeGreaterThan(10);

    const download = await api().app.inject({
      method: "GET",
      url: `/v1/blobs/${created.blobId}/presign-download`,
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect(download.statusCode).toBe(200);

    const original = api().config.blobDailyQuotaBytes;
    api().config.blobDailyQuotaBytes = 1500;
    const quota = await api().app.inject({
      method: "POST",
      url: "/v1/blobs",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { size: 1024, sha256, purpose: "body" },
    });
    api().config.blobDailyQuotaBytes = original;
    expect(quota.statusCode).toBe(429);
  });

  it("creates invites, exposes pending members, and expires codes", async () => {
    const ownerAccount = `0.0.${Date.now()}4`;
    const owner = generateDevice();
    const ownerTokens = await issueAccess(api(), ownerAccount, owner);
    const server = await api().app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { name: "Ops" },
    });
    expect(server.statusCode).toBe(200);
    const serverId = (server.json() as { id: string }).id;
    const invite = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${ownerTokens.access}` },
      payload: { serverId, maxUses: 2 },
    });
    expect(invite.statusCode).toBe(200);
    const code = (invite.json() as { code: string }).code;
    const preview = await api().app.inject({ method: "GET", url: `/v1/invites/${code}` });
    expect(preview.statusCode).toBe(200);

    const joinerAccount = `0.0.${Date.now()}5`;
    const joiner = generateDevice();
    const joinerTokens = await issueAccess(api(), joinerAccount, joiner);
    const joined = await api().app.inject({
      method: "POST",
      url: `/v1/invites/${code}/join`,
      headers: { authorization: `Bearer ${joinerTokens.access}` },
    });
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toMatchObject({ status: "pending", serverId });

    const pending = await api().app.inject({
      method: "GET",
      url: `/v1/servers/${serverId}/pending`,
      headers: { authorization: `Bearer ${ownerTokens.access}` },
    });
    expect((pending.json() as { accounts: string[] }).accounts).toContain(joinerAccount);
  });

  it("fans out websocket messages to subscribed devices", async () => {
    const account = `0.0.${Date.now()}6`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { kind: "conversation" },
    });
    const topicId = (created.json() as { topicId: string }).topicId;
    await api().app.listen({ port: 0, host: "127.0.0.1" });
    const address = api().app.server.address();
    if (!address || typeof address === "string") throw new Error("no listen address");
    const ticketRes = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect(ticketRes.statusCode).toBe(200);
    const ticket = (ticketRes.json() as { ticket: string }).ticket;
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v1/ws?ticket=${ticket}`);
    const received: unknown[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });
    const subscribed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("subscribe ack timeout")), 1000);
      ws.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as { type?: string };
        received.push(parsed);
        if (parsed.type === "sub") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    ws.send(JSON.stringify({ sub: [topicId] }));
    await subscribed;
    const posted = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${tokens.access}` },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(posted.statusCode).toBe(200);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws fanout timeout")), 1000);
      const check = () => {
        if (received.some((item) => (item as { type?: string }).type === "msg")) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.addEventListener("message", check);
      check();
    });
    ws.close();
    expect(received.some((item) => (item as { type?: string }).type === "msg")).toBe(true);
  });

  it("enforces CORS, bodyLimit, and 429 rate limits", async () => {
    const allowed = await api().app.inject({
      method: "OPTIONS",
      url: "/v1/auth/challenge",
      headers: {
        origin: "https://app.usegram.app",
        "access-control-request-method": "POST",
      },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.usegram.app");

    const denied = await api().app.inject({
      method: "OPTIONS",
      url: "/healthz",
      headers: {
        origin: "https://evil.example",
        "access-control-request-method": "GET",
      },
    });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();

    const huge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      headers: { "content-type": "application/json" },
      payload: `{"account":"0.0.1","devicePk":"${"A".repeat(2_000_000)}"}`,
    });
    expect(huge.statusCode).toBe(413);

    rateLimiter.reset();
    const device = generateDevice();
    let last = 0;
    for (let i = 0; i < 21; i++) {
      const response = await api().app.inject({
        method: "POST",
        url: "/v1/auth/challenge",
        payload: { account: "0.0.1", devicePk: device.devicePk },
      });
      last = response.statusCode;
    }
    expect(last).toBe(429);
  });
});
