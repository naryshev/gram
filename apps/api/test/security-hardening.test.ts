import { PREPARE_RATE_LIMIT_PER_IP } from "../src/routes/devices.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import {
  EnvelopeKind,
  buildRevocationText,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
  parseBindingText,
} from "@gram/protocol";
import { loadConfig } from "../src/config.js";
import { cleanupEphemeralTables } from "../src/db/cleanup.js";
import {
  acl,
  authChallenges,
  conversations,
  devicePrepares,
  idempotency,
  invites,
  refreshTokens,
  servers,
  wsTickets,
} from "../src/db/schema.js";
import { S3BlobStore } from "../src/blobs/s3.js";
import { RateLimiter, rateLimiter } from "../src/rate-limit.js";
import { dmPairKey } from "../src/relay/service.js";
import { buildServer, sanitizeLogUrl } from "../src/server.js";
import { WsHub } from "../src/ws/hub.js";
import {
  generateAccountKey,
  generateDevice,
  issueAccess,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

function sha256B64(byte: number): string {
  return encodeBase64Url(new Uint8Array(32).fill(byte));
}

function fakeSocket(): WebSocket {
  return {
    readyState: 1,
    on: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
  } as unknown as WebSocket;
}

describe("security hardening regressions (PR 1)", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | null = null;
  let seq = 900_000;

  function nextAccount(): string {
    seq += 1;
    return `0.0.${seq}`;
  }

  function api() {
    if (!ctx) throw new Error("test api not initialized");
    return ctx;
  }

  async function createAuthenticatedUser() {
    const account = nextAccount();
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    return { account, device, tokens };
  }

  async function linkUserWithWallet() {
    const account = nextAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    rateLimiter.reset();
    const prepared = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string; inboxTopic: string; dirTopic: string };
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
    const reg = registered.json() as { sequence: number; consensusTimestamp: string; inboxTopic: string };
    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const tokenRes = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(tokenRes.statusCode).toBe(200);
    return {
      account,
      wallet,
      device,
      tokens: tokenRes.json() as { access: string; refresh: string },
      inboxTopic: reg.inboxTopic,
      dirTopic: prep.dirTopic,
    };
  }

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    if (!ctx) return;
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });

  it("H-1: tracks per-client IP rate-limit buckets via Fastify trustProxy", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    for (let i = 0; i < PREPARE_RATE_LIMIT_PER_IP; i++) {
      const acc = nextAccount();
      api().fakeRelay.setAccountKey(acc, { type: "ED25519", keyHex: wallet.keyHex });
      const dev = generateDevice();
      const res = await api().app.inject({
        method: "POST",
        url: "/v1/devices/prepare",
        headers: { "x-forwarded-for": "203.0.113.10" },
        payload: { account: acc, devicePk: dev.devicePk },
      });
      expect(res.statusCode).toBe(200);
    }

    const blockedSameIp = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: { "x-forwarded-for": "203.0.113.10" },
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(blockedSameIp.statusCode).toBe(429);

    const allowedOtherIp = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: { "x-forwarded-for": "203.0.113.11" },
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(allowedOtherIp.statusCode).toBe(200);

    expect(loadConfig({ NODE_ENV: "test" }).trustProxy).toBe("loopback,uniquelocal,linklocal");
    expect(loadConfig({ NODE_ENV: "test", TRUST_PROXY: "false" }).trustProxy).toBe(false);
    expect(loadConfig({ NODE_ENV: "test", TRUST_PROXY: "2" }).trustProxy).toBe(2);
    expect(loadConfig({ NODE_ENV: "test", TRUST_PROXY: "10.0.0.0/8,127.0.0.1" }).trustProxy).toEqual([
      "10.0.0.0/8",
      "127.0.0.1",
    ]);
  });


  it("B4: spoofed leftmost X-Forwarded-For cannot bypass prepare rate limits", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    for (let i = 0; i < PREPARE_RATE_LIMIT_PER_IP; i++) {
      const left = `1.2.3.${(i % 200) + 1}`;
      const acc = nextAccount();
      api().fakeRelay.setAccountKey(acc, { type: "ED25519", keyHex: wallet.keyHex });
      const res = await api().app.inject({
        method: "POST",
        url: "/v1/devices/prepare",
        headers: { "x-forwarded-for": `${left}, 198.51.100.10` },
        payload: { account: acc, devicePk: generateDevice().devicePk },
      });
      expect(res.statusCode).toBe(200);
    }

    const blocked = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.10" },
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(blocked.statusCode).toBe(429);

    const blockedOtherSpoof = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: { "x-forwarded-for": "5.6.7.8, 198.51.100.10" },
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(blockedOtherSpoof.statusCode).toBe(429);

    const otherClient = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.11" },
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(otherClient.statusCode).toBe(200);
  });

  it("H-2: blocks BOLA on POST /v1/groups (serverId) and GET /v1/servers/:id", async () => {
    rateLimiter.reset();
    const owner = await createAuthenticatedUser();
    const stranger = await createAuthenticatedUser();

    const created = await api().app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { name: "Private Guild" },
    });
    expect(created.statusCode).toBe(200);
    const serverId = (created.json() as { id: string }).id;

    // Non-member cannot attach a group/channel to another user's server
    const groupBola = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${stranger.tokens.access}` },
      payload: { members: [stranger.account], serverId },
    });
    expect(groupBola.statusCode).toBe(403);

    // Owner CAN attach a channel to their own server
    const ownerGroup = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { members: [owner.account], serverId },
    });
    expect(ownerGroup.statusCode).toBe(200);

    // Non-member cannot read private server metadata
    const serverBola = await api().app.inject({
      method: "GET",
      url: `/v1/servers/${serverId}`,
      headers: { authorization: `Bearer ${stranger.tokens.access}` },
    });
    expect(serverBola.statusCode).toBe(403);

    // Owner CAN read private server metadata
    const ownerRead = await api().app.inject({
      method: "GET",
      url: `/v1/servers/${serverId}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(ownerRead.statusCode).toBe(200);

    // Public servers ARE readable by non-members
    await api().db.update(servers).set({ isPublic: true }).where(eq(servers.id, serverId));
    const publicRead = await api().app.inject({
      method: "GET",
      url: `/v1/servers/${serverId}`,
      headers: { authorization: `Bearer ${stranger.tokens.access}` },
    });
    expect(publicRead.statusCode).toBe(200);
  });

  it("H-4: sets HTTP security headers and Cache-Control/Vary on /v1 routes", async () => {
    rateLimiter.reset();
    const user = await createAuthenticatedUser();
    const dirRes = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${user.account}`,
      headers: { authorization: `Bearer ${user.tokens.access}` },
    });
    expect(dirRes.statusCode).toBe(200);
    expect(dirRes.headers["strict-transport-security"]).toContain("max-age=63072000");
    expect(dirRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(dirRes.headers["x-frame-options"]).toBe("DENY");
    expect(dirRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(dirRes.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(dirRes.headers["cache-control"]).toBe("private, no-store");
    expect(String(dirRes.headers["vary"])).toContain("Authorization");
  });

  it("H-5: prepare signs the real inbox topic and rate-limits auth/invites/WS/blobs", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();

    const prepRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepRes.statusCode).toBe(200);
    const prep = prepRes.json() as { inboxTopic: string; template: string };
    expect(prep.inboxTopic).toMatch(/^0\.0\.[1-9][0-9]*$/);
    expect(prep.inboxTopic).not.toBe("0.0.0");
    expect(parseBindingText(prep.template)?.inboxTopic).toBe(prep.inboxTopic);

    const replay = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { inboxTopic: string }).inboxTopic).toBe(prep.inboxTopic);

    const badReg = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(generateAccountKey().secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(badReg.statusCode).toBe(401);

    const goodReg = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(goodReg.statusCode).toBe(200);
    const regBody = goodReg.json() as { inboxTopic: string };
    expect(regBody.inboxTopic).toBe(prep.inboxTopic);

    const directory = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${account}`,
    });
    expect(directory.statusCode).toBe(200);
    const dirBody = directory.json() as {
      devices: Array<{ deviceId: string; binding: { text: string } }>;
      inboxTopics: Record<string, string>;
    };
    expect(dirBody.inboxTopics[device.deviceId]).toBe(prep.inboxTopic);
    expect(parseBindingText(dirBody.devices[0]!.binding.text)?.inboxTopic).toBe(prep.inboxTopic);

    // Rate limit on POST /v1/ws/ticket
    rateLimiter.reset();
    const user = await createAuthenticatedUser();
    for (let i = 0; i < 30; i++) {
      const ticketRes = await api().app.inject({
        method: "POST",
        url: "/v1/ws/ticket",
        headers: { authorization: `Bearer ${user.tokens.access}` },
      });
      expect(ticketRes.statusCode).toBe(200);
    }
    const limitedTicket = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${user.tokens.access}` },
    });
    expect(limitedTicket.statusCode).toBe(429);

    // Rate limit on GET /v1/invites/:code
    rateLimiter.reset();
    for (let i = 0; i < 30; i++) {
      await api().app.inject({
        method: "GET",
        url: "/v1/invites/nonexistentcode123456",
        headers: { "x-forwarded-for": "198.51.100.7" },
      });
    }
    const limitedInvite = await api().app.inject({
      method: "GET",
      url: "/v1/invites/nonexistentcode123456",
      headers: { "x-forwarded-for": "198.51.100.7" },
    });
    expect(limitedInvite.statusCode).toBe(429);

    // Rate limit on POST /v1/auth/token
    rateLimiter.reset();
    for (let i = 0; i < 20; i++) {
      await api().app.inject({
        method: "POST",
        url: "/v1/auth/token",
        headers: { "x-forwarded-for": "198.51.100.8" },
        payload: {
          account: user.account,
          devicePk: user.device.devicePk,
          nonce: encodeBase64Url(new Uint8Array(16).fill(7)),
          sig: encodeBase64Url(new Uint8Array(64).fill(1)),
        },
      });
    }
    const limitedAuthToken = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      headers: { "x-forwarded-for": "198.51.100.8" },
      payload: {
        account: user.account,
        devicePk: user.device.devicePk,
        nonce: encodeBase64Url(new Uint8Array(16).fill(7)),
        sig: encodeBase64Url(new Uint8Array(64).fill(1)),
      },
    });
    expect(limitedAuthToken.statusCode).toBe(429);
  });

  it("M-1: enforces blob download ACL and S3 octet-stream/attachment presigned URL constraints", async () => {
    rateLimiter.reset();
    const alice = await createAuthenticatedUser();
    const bob = await createAuthenticatedUser();
    const carol = await createAuthenticatedUser();
    const eve = await createAuthenticatedUser();

    // Create DM between Alice and Bob, and a separate group between Alice and Carol
    const dmRes = await api().app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${alice.tokens.access}` },
      payload: { peer: bob.account },
    });
    expect(dmRes.statusCode).toBe(200);
    const dmId = (dmRes.json() as { conversationId: string }).conversationId;

    const grpRes = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${alice.tokens.access}` },
      payload: { members: [carol.account] },
    });
    expect(grpRes.statusCode).toBe(200);

    // 1. Unscoped blob: Alice (uploader) & Bob (shared DM) allowed; Eve (unrelated) denied 403
    const unscopedUpload = await api().app.inject({
      method: "POST",
      url: "/v1/blobs/presign-upload",
      headers: { authorization: `Bearer ${alice.tokens.access}` },
      payload: { size: 128, sha256: sha256B64(1), purpose: "attachment" },
    });
    expect(unscopedUpload.statusCode).toBe(200);
    const unscopedBlobId = (unscopedUpload.json() as { blobId: string }).blobId;

    expect(
      (
        await api().app.inject({
          method: "GET",
          url: `/v1/blobs/${unscopedBlobId}/presign-download`,
          headers: { authorization: `Bearer ${bob.tokens.access}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await api().app.inject({
          method: "GET",
          url: `/v1/blobs/${unscopedBlobId}/presign-download`,
          headers: { authorization: `Bearer ${eve.tokens.access}` },
        })
      ).statusCode,
    ).toBe(403);

    // 2. Scoped blob (with conversationId = dmId): Bob allowed, Carol (different conv) denied 403
    const scopedUpload = await api().app.inject({
      method: "POST",
      url: "/v1/blobs/presign-upload",
      headers: { authorization: `Bearer ${alice.tokens.access}` },
      payload: { size: 128, sha256: sha256B64(2), purpose: "attachment", conversationId: dmId },
    });
    expect(scopedUpload.statusCode).toBe(200);
    const scopedBlobId = (scopedUpload.json() as { blobId: string }).blobId;

    expect(
      (
        await api().app.inject({
          method: "GET",
          url: `/v1/blobs/${scopedBlobId}/presign-download`,
          headers: { authorization: `Bearer ${bob.tokens.access}` },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await api().app.inject({
          method: "GET",
          url: `/v1/blobs/${scopedBlobId}/presign-download`,
          headers: { authorization: `Bearer ${carol.tokens.access}` },
        })
      ).statusCode,
    ).toBe(403);

    // Non-member cannot upload scoped to another conversation
    expect(
      (
        await api().app.inject({
          method: "POST",
          url: "/v1/blobs/presign-upload",
          headers: { authorization: `Bearer ${eve.tokens.access}` },
          payload: { size: 64, sha256: sha256B64(3), purpose: "attachment", conversationId: dmId },
        })
      ).statusCode,
    ).toBe(403);

    // 3. S3BlobStore presigned URLs enforce octet-stream and attachment disposition
    const s3 = new S3BlobStore({
      endpoint: "https://s3.example.test",
      region: "us-east-1",
      bucket: "gram-test",
      accessKey: "test-access-key",
      secretKey: "test-secret-key",
      forcePathStyle: true,
    });
    const uploadUrl = await s3.presignUpload("aaaaaaaaaaaaaaaaaaaaaa", 128, sha256B64(4));
    expect(uploadUrl).toContain("X-Amz-SignedHeaders=");
    expect(decodeURIComponent(uploadUrl)).toContain("content-type");
    const downloadUrl = await s3.presignDownload("aaaaaaaaaaaaaaaaaaaaaa");
    const parsedDownload = new URL(downloadUrl);
    expect(parsedDownload.searchParams.get("response-content-type")).toBe("application/octet-stream");
    expect(parsedDownload.searchParams.get("response-content-disposition")).toBe("attachment");
  });

  it("M-2: prevents a conversation admin from removing the conversation owner in updateAcl()", async () => {
    rateLimiter.reset();
    const owner = await createAuthenticatedUser();
    const admin = await createAuthenticatedUser();
    const member = await createAuthenticatedUser();

    const grp = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { members: [admin.account, member.account] },
    });
    expect(grp.statusCode).toBe(200);
    const conversationId = (grp.json() as { conversationId: string }).conversationId;

    await api()
      .db.update(acl)
      .set({ role: "admin" })
      .where(and(eq(acl.conversationId, conversationId), eq(acl.account, admin.account)));

    // Admin attempting to remove owner -> 403 FORBIDDEN
    const removeOwner = await api().app.inject({
      method: "PUT",
      url: `/v1/conversations/${conversationId}/acl`,
      headers: { authorization: `Bearer ${admin.tokens.access}` },
      payload: { add: [], remove: [owner.account], sig: encodeBase64Url(new Uint8Array(64).fill(1)) },
    });
    expect(removeOwner.statusCode).toBe(403);

    // Admin CAN remove a regular member
    const removeMember = await api().app.inject({
      method: "PUT",
      url: `/v1/conversations/${conversationId}/acl`,
      headers: { authorization: `Bearer ${admin.tokens.access}` },
      payload: { add: [], remove: [member.account], sig: encodeBase64Url(new Uint8Array(64).fill(1)) },
    });
    expect(removeMember.statusCode).toBe(200);
  });

  it("M-3: redacts WS ticket in logs and enforces WsHub per-device socket and per-socket topic caps", () => {
    expect(sanitizeLogUrl("/v1/ws?ticket=super-secret-ticket&foo=bar")).toBe(
      "/v1/ws?ticket=[redacted]&foo=bar",
    );
    expect(sanitizeLogUrl("/v1/ws?foo=1&ticket=abc123")).toBe("/v1/ws?foo=1&ticket=[redacted]");
    expect(sanitizeLogUrl("/v1/healthz")).toBe("/v1/healthz");

    const hub = new WsHub({ maxSocketsPerDevice: 2, maxTopicsPerSocket: 3 });
    const c1 = hub.add(fakeSocket(), "0.0.10", "aaaaaaaaaaaaaaaa");
    hub.add(fakeSocket(), "0.0.10", "aaaaaaaaaaaaaaaa");
    expect(() => hub.add(fakeSocket(), "0.0.10", "aaaaaaaaaaaaaaaa")).toThrow(/too many/);

    hub.subscribe(c1, ["0.0.1", "0.0.2", "0.0.3"]);
    expect(() => hub.subscribe(c1, ["0.0.4"])).toThrow(/topic subscription limit/);
  });

  it("M-4: bounds RateLimiter map size under high-cardinality key floods", () => {
    const limiter = new RateLimiter({ maxEntries: 50, sweepIntervalMs: 60_000 });
    const now = Date.now();
    for (let i = 0; i < 300; i++) {
      limiter.hit(`ip:${i}`, 5, 60_000, now);
    }
    expect(limiter.rawSize()).toBeLessThanOrEqual(50);
  });

  it("M-5: rotates refresh tokens, detects reuse by revoking the family, and supports POST /v1/auth/logout", async () => {
    rateLimiter.reset();
    const user = await createAuthenticatedUser();

    // Rotate refresh token once
    const r1 = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${user.tokens.refresh}` },
    });
    expect(r1.statusCode).toBe(200);
    const body1 = r1.json() as { access: string; refresh: string };
    expect(body1.access).toBeTruthy();
    expect(body1.refresh).toBeTruthy();
    expect(body1.refresh).not.toBe(user.tokens.refresh);

    // Replay the OLD (already rotated) refresh token -> 401 + revokes entire family
    const replay = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${user.tokens.refresh}` },
    });
    expect(replay.statusCode).toBe(401);

    // The newer rotated token from the same family is now also revoked!
    const afterReplay = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${body1.refresh}` },
    });
    expect(afterReplay.statusCode).toBe(401);

    // Fresh login + POST /v1/auth/logout revokes the refresh token
    const user2 = await createAuthenticatedUser();
    const logoutRes = await api().app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${user2.tokens.refresh}` },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutRes.json()).toEqual({ ok: true });

    const postLogoutRefresh = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${user2.tokens.refresh}` },
    });
    expect(postLogoutRefresh.statusCode).toBe(401);
  });

  it("M-7: indexes DM lookups via dm_pair_key and deduplicates reverse/concurrent POST /v1/dms", async () => {
    rateLimiter.reset();
    const alice = await createAuthenticatedUser();
    const bob = await createAuthenticatedUser();

    const [first, second] = await Promise.all([
      api().app.inject({
        method: "POST",
        url: "/v1/dms",
        headers: { authorization: `Bearer ${alice.tokens.access}` },
        payload: { peer: bob.account },
      }),
      api().app.inject({
        method: "POST",
        url: "/v1/dms",
        headers: { authorization: `Bearer ${bob.tokens.access}` },
        payload: { peer: alice.account },
      }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const dm1 = first.json() as { conversationId: string; topicId: string; created: boolean };
    const dm2 = second.json() as { conversationId: string; topicId: string; created: boolean };
    expect(dm1.conversationId).toBe(dm2.conversationId);
    expect(dm1.topicId).toBe(dm2.topicId);

    const stored = await api()
      .db.select()
      .from(conversations)
      .where(eq(conversations.dmPairKey, dmPairKey(alice.account, bob.account)));
    expect(stored).toHaveLength(1);
  });

  it("L-1: validates Idempotency-Key header and cleans up expired ephemeral rows", async () => {
    rateLimiter.reset();
    const user = await createAuthenticatedUser();
    const grp = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${user.tokens.access}` },
      payload: { members: [] },
    });
    const topicId = (grp.json() as { topicId: string }).topicId;

    const badKey = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: {
        authorization: `Bearer ${user.tokens.access}`,
        "idempotency-key": "invalid key with spaces!",
      },
      payload: { envelope: "AAAA" },
    });
    expect(badKey.statusCode).toBe(400);

    const tooLongKey = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: {
        authorization: `Bearer ${user.tokens.access}`,
        "idempotency-key": "k".repeat(129),
      },
      payload: { envelope: "AAAA" },
    });
    expect(tooLongKey.statusCode).toBe(400);

    // Insert expired ephemeral rows and verify cleanupEphemeralTables removes them
    const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await api().db.insert(authChallenges).values({
      nonce: "expired-nonce-1",
      account: user.account,
      devicePk: user.device.devicePk,
      text: "expired",
      expiresAt: past,
    });
    await api().db.insert(wsTickets).values({
      ticketHash: "expired-ticket-hash-1",
      account: user.account,
      deviceId: user.device.deviceId,
      devicePk: user.device.devicePk,
      expiresAt: past,
    });
    await api().db.insert(devicePrepares).values({
      account: user.account,
      devicePk: "expired-device-pk-1",
      deviceId: "1111111111111111",
      inboxTopic: "0.0.0",
      expiresAt: past,
    });
    await api().db.insert(refreshTokens).values({
      id: "expired-rt-1",
      account: user.account,
      deviceId: user.device.deviceId,
      tokenHash: "expired-rt-hash-1",
      familyId: "expired-rt-1",
      expiresAt: past,
    });
    await api().db.insert(idempotency).values({
      key: "old-idemp-key-1",
      account: user.account,
      topicId,
      status: "done",
      response: { ok: true },
      createdAt: past,
    });

    const cleaned = await cleanupEphemeralTables(api().db);
    expect(cleaned.authChallenges).toBeGreaterThanOrEqual(1);
    expect(cleaned.wsTickets).toBeGreaterThanOrEqual(1);
    expect(cleaned.devicePrepares).toBeGreaterThanOrEqual(1);
    expect(cleaned.refreshTokens).toBeGreaterThanOrEqual(1);
    expect(cleaned.idempotency).toBeGreaterThanOrEqual(1);
  });

  it("L-2: enforces authenticated caller account binding on POST /v1/directory/submit KEY_REVOKE", async () => {
    rateLimiter.reset();
    const victim = await linkUserWithWallet();
    const attacker = await createAuthenticatedUser();

    const revokeText = buildRevocationText({
      network: "mainnet",
      account: victim.account,
      deviceId: victim.device.deviceId,
      deviceSigningKeyHex: Buffer.from(victim.device.publicKey).toString("hex"),
      dirTopic: victim.dirTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "00112233445566778899aabbccddeeff",
    });
    const body = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: revokeText,
      sig: signWalletText(victim.wallet.secretKey, revokeText),
    });
    const envelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
    );

    const res = await api().app.inject({
      method: "POST",
      url: "/v1/directory/submit",
      headers: { authorization: `Bearer ${attacker.tokens.access}` },
      payload: { envelope },
    });
    expect(res.statusCode).toBe(403);
  });

  it("L-3: disables /v1/openapi.json in production by default unless OPENAPI_ENABLED=true", async () => {
    const prodEnv = {
      NODE_ENV: "production",
      DATABASE_URL: process.env.DATABASE_URL,
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example.test",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access-key",
      S3_SECRET_KEY: "prod-secret-key",
      LOG_LEVEL: "silent",
      EXPLORE_INDEXER_ENABLED: "false",
    };
    const prodConfig = loadConfig(prodEnv);
    expect(prodConfig.openApiEnabled).toBe(false);
    expect(loadConfig({ ...prodEnv, OPENAPI_ENABLED: "true" }).openApiEnabled).toBe(true);

    const prodApp = await buildServer(prodConfig, api().db, api().runtime);
    await prodApp.ready();
    try {
      const res = await prodApp.inject({ method: "GET", url: "/v1/openapi.json" });
      expect(res.statusCode).toBe(404);
    } finally {
      await prodApp.close();
    }
  });

  it("L-4: does not consume invite uses when caller is already an active server member", async () => {
    rateLimiter.reset();
    const owner = await createAuthenticatedUser();
    const member = await createAuthenticatedUser();

    const srv = await api().app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { name: "Invite Guild" },
    });
    const serverId = (srv.json() as { id: string }).id;

    const inv = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { serverId, maxUses: 1 },
    });
    expect(inv.statusCode).toBe(200);
    const code = (inv.json() as { code: string }).code;

    // Owner is already an active member -> joining must NOT consume the 1 available use
    const ownerJoin = await api().app.inject({
      method: "POST",
      url: `/v1/invites/${code}/join`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(ownerJoin.statusCode).toBe(200);
    expect(ownerJoin.json()).toMatchObject({ status: "member" });

    const [afterOwner] = await api().db.select().from(invites).where(eq(invites.code, code));
    expect(afterOwner?.uses).toBe(0);

    // Non-member can still redeem that 1 use
    const memberJoin = await api().app.inject({
      method: "POST",
      url: `/v1/invites/${code}/join`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(memberJoin.statusCode).toBe(200);
    expect(memberJoin.json()).toMatchObject({ status: "pending" });

    const [afterMember] = await api().db.select().from(invites).where(eq(invites.code, code));
    expect(afterMember?.uses).toBe(1);
  });
});
