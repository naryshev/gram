import { parseBindingText } from "@gram/protocol";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acl, devicePrepares, devices, invites } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  generateAccountKey,
  generateDevice,
  issueAccess,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

const CHROME_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

describe("backend solo groups, invite expiry, and device labels", () => {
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

  async function ownerSession() {
    const account = `0.0.${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    return { account, tokens };
  }

  async function linkedDevice(options?: {
    deviceLabel?: string | null;
    headers?: Record<string, string>;
  }) {
    const accountNum = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const account = `0.0.${accountNum}`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    rateLimiter.reset();
    const prepared = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      headers: options?.headers,
      payload: {
        account,
        devicePk: device.devicePk,
        ...(options?.deviceLabel !== undefined ? { deviceLabel: options.deviceLabel } : {}),
      },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string };
    expect(parseBindingText(prep.template)?.deviceId).toBe(device.deviceId);
    const registered = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      headers: options?.headers,
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
        ...(options?.deviceLabel !== undefined ? { deviceLabel: options.deviceLabel } : {}),
      },
    });
    expect(registered.statusCode).toBe(200);
    const tokens = await issueAccessAfterLink(account, device);
    return {
      account,
      device,
      wallet,
      tokens,
      template: prep.template,
      sig: signWalletText(wallet.secretKey, prep.template),
    };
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
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(token.statusCode).toBe(200);
    return token.json() as { access: string; refresh: string };
  }

  it("creates solo groups when members is omitted, empty, or only the creator", async () => {
    const owner = await ownerSession();
    const cases: Array<Record<string, unknown>> = [{}, { members: [] }, { members: [owner.account] }];
    for (const payload of cases) {
      const created = await api().app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload,
      });
      expect(created.statusCode).toBe(200);
      const body = created.json() as { conversationId: string; topicId: string };
      const members = await api()
        .db.select()
        .from(acl)
        .where(eq(acl.conversationId, body.conversationId));
      expect(members).toHaveLength(1);
      expect(members[0]).toMatchObject({ account: owner.account, role: "owner" });
    }

    const topicCases: Array<Record<string, unknown>> = [
      { kind: "group" },
      { kind: "group", members: [] },
      { kind: "group", members: [owner.account] },
    ];
    for (const payload of topicCases) {
      const created = await api().app.inject({
        method: "POST",
        url: "/v1/topics",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload,
      });
      expect(created.statusCode).toBe(200);
      const body = created.json() as { conversationId: string };
      const members = await api()
        .db.select()
        .from(acl)
        .where(eq(acl.conversationId, body.conversationId));
      expect(members.map((row) => row.account)).toEqual([owner.account]);
      expect(members[0]?.role).toBe("owner");
    }
  });

  it("deduplicates members and still rejects 0x account ids", async () => {
    const owner = await ownerSession();
    const created = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { members: [owner.account, "0.0.42", "0.0.42"] },
    });
    expect(created.statusCode).toBe(200);
    const conversationId = (created.json() as { conversationId: string }).conversationId;
    const members = await api().db.select().from(acl).where(eq(acl.conversationId, conversationId));
    expect(members.map((row) => row.account).sort()).toEqual([owner.account, "0.0.42"].sort());

    const rejectedGroup = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { members: ["0x0000000000000000000000000000000000000001"] },
    });
    expect(rejectedGroup.statusCode).toBe(400);
    expect(rejectedGroup.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });

    const rejectedTopic = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { kind: "group", members: ["0xabc"] },
    });
    expect(rejectedTopic.statusCode).toBe(400);
    expect(rejectedTopic.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });
  });

  it("defaults invite expiry to 72 hours and returns expiresAt on create and lookup", async () => {
    const owner = await ownerSession();
    const createdTopic = await api().app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { kind: "group", members: [] },
    });
    const conversationId = (createdTopic.json() as { conversationId: string }).conversationId;
    const before = Date.now();
    const invite = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { conversationId },
    });
    expect(invite.statusCode).toBe(200);
    const body = invite.json() as { code: string; expires: string; expiresAt: string };
    expect(body.expiresAt).toBe(body.expires);
    const expiresMs = Date.parse(body.expiresAt);
    expect(expiresMs).toBeGreaterThanOrEqual(before + 72 * 3600 * 1000 - 5_000);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + 72 * 3600 * 1000 + 5_000);

    const preview = await api().app.inject({ method: "GET", url: `/v1/invites/${body.code}` });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      code: body.code,
      conversationId,
      expiresAt: body.expiresAt,
      expired: false,
    });
  });

  it("caps invite TTL and rejects non-positive or already expired values", async () => {
    const owner = await ownerSession();
    const createdTopic = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { members: [] },
    });
    const conversationId = (createdTopic.json() as { conversationId: string }).conversationId;

    const tooLong = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: {
        conversationId,
        expiresAt: new Date(Date.now() + 31 * 24 * 3600 * 1000).toISOString(),
      },
    });
    expect(tooLong.statusCode).toBe(400);

    const past = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { conversationId, expiresAt: new Date(Date.now() - 1000).toISOString() },
    });
    expect(past.statusCode).toBe(400);

    const zeroTtl = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { conversationId, ttlSeconds: 0 },
    });
    expect(zeroTtl.statusCode).toBe(400);
  });

  it("returns 410 Invite link expired for GET and join on expired codes", async () => {
    const owner = await ownerSession();
    const createdTopic = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: {},
    });
    const conversationId = (createdTopic.json() as { conversationId: string }).conversationId;
    const invite = await api().app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { conversationId, ttlSeconds: 3600 },
    });
    const code = (invite.json() as { code: string }).code;
    await api()
      .db.update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.code, code));

    const preview = await api().app.inject({ method: "GET", url: `/v1/invites/${code}` });
    expect(preview.statusCode).toBe(410);
    expect(preview.json()).toMatchObject({
      error: { code: "INVITE_EXPIRED", message: "Invite link expired" },
    });

    const joiner = await ownerSession();
    const joined = await api().app.inject({
      method: "POST",
      url: `/v1/invites/${code}/join`,
      headers: { authorization: `Bearer ${joiner.tokens.access}` },
    });
    expect(joined.statusCode).toBe(410);
    expect(joined.json()).toMatchObject({
      error: { code: "INVITE_EXPIRED", message: "Invite link expired" },
    });
  });

  it("persists a client deviceLabel and returns it from directory reads", async () => {
    const linked = await linkedDevice({ deviceLabel: "Travel laptop" });
    const directory = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${linked.account}`,
      headers: { authorization: `Bearer ${linked.tokens.access}` },
    });
    expect(directory.statusCode).toBe(200);
    const body = directory.json() as { devices: Array<{ deviceLabel: string | null }> };
    expect(body.devices[0]?.deviceLabel).toBe("Travel laptop");

    const batch = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      headers: { authorization: `Bearer ${linked.tokens.access}` },
      payload: { accounts: [linked.account] },
    });
    expect(batch.statusCode).toBe(200);
    expect(
      (batch.json() as { results: Array<{ directory: { devices: Array<{ deviceLabel: string | null }> } }> })
        .results[0]?.directory.devices[0]?.deviceLabel,
    ).toBe("Travel laptop");
  });

  it("derives a privacy-safe label from User-Agent and geo headers", async () => {
    const headers = {
      "user-agent": CHROME_WINDOWS,
      "cf-ipcity": "Los%20Angeles",
      "cf-ipcountry": "US",
      "x-forwarded-for": "203.0.113.10",
    };
    const linked = await linkedDevice({ headers });
    const directory = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${linked.account}`,
      headers: { authorization: `Bearer ${linked.tokens.access}` },
    });
    const body = directory.json() as { devices: Array<{ deviceLabel: string | null }> };
    expect(body.devices[0]?.deviceLabel).toBe("Chrome on Windows · Los Angeles, US");

    const stored = await api()
      .db.select()
      .from(devices)
      .where(and(eq(devices.account, linked.account), eq(devices.deviceId, linked.device.deviceId)));
    const prepares = await api()
      .db.select()
      .from(devicePrepares)
      .where(eq(devicePrepares.account, linked.account));
    const persisted = JSON.stringify({ stored, prepares, body });
    expect(persisted).not.toContain(CHROME_WINDOWS);
    expect(persisted).not.toContain("Mozilla/5.0");
    expect(persisted).not.toContain("203.0.113.10");
    expect(persisted).not.toContain("AppleWebKit");
    expect(stored[0]?.deviceLabel).toBe("Chrome on Windows · Los Angeles, US");
  });

  it("returns a null deviceLabel when no client label or request hints exist", async () => {
    const linked = await linkedDevice({
      headers: { "user-agent": "" },
    });
    const directory = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${linked.account}`,
    });
    const body = directory.json() as { devices: Array<{ deviceLabel: string | null }> };
    expect(body.devices[0]?.deviceLabel).toBeNull();
    const stored = await api()
      .db.select()
      .from(devices)
      .where(and(eq(devices.account, linked.account), eq(devices.deviceId, linked.device.deviceId)));
    expect(stored[0]?.deviceLabel).toBeNull();
  });

  it("does not overwrite a stored deviceLabel on unauthenticated prepare or KEY_BINDING replay", async () => {
    const accountNum = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const account = `0.0.${accountNum}`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    rateLimiter.reset();

    const firstPrepare = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk, deviceLabel: "Owner laptop" },
    });
    expect(firstPrepare.statusCode).toBe(200);
    const replayPrepare = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk, deviceLabel: "Attacker phone" },
    });
    expect(replayPrepare.statusCode).toBe(200);
    const prepares = await api()
      .db.select()
      .from(devicePrepares)
      .where(eq(devicePrepares.account, account));
    expect(prepares[0]?.deviceLabel).toBe("Owner laptop");

    const template = (firstPrepare.json() as { template: string }).template;
    const registered = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: template,
        sig: signWalletText(wallet.secretKey, template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);

    const replayRegister = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: template,
        sig: signWalletText(wallet.secretKey, template),
        keyType: "ed25519",
        deviceLabel: "Hijacked label",
      },
    });
    expect(replayRegister.statusCode).toBe(200);
    const stored = await api()
      .db.select()
      .from(devices)
      .where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId)));
    expect(stored[0]?.deviceLabel).toBe("Owner laptop");
  });

  it("returns deviceLabel only to the authenticated owner of the directory account", async () => {
    const owner = await linkedDevice({ deviceLabel: "Travel laptop" });
    const stranger = await linkedDevice({ deviceLabel: "Other device" });

    const ownerGet = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${owner.account}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(ownerGet.statusCode).toBe(200);
    expect(
      (ownerGet.json() as { devices: Array<{ deviceLabel: string | null }> }).devices[0]?.deviceLabel,
    ).toBe("Travel laptop");

    const ownerBatch = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { accounts: [owner.account, stranger.account] },
    });
    expect(ownerBatch.statusCode).toBe(200);
    const ownerBatchBody = ownerBatch.json() as {
      results: Array<{ account: string; directory: { devices: Array<{ deviceLabel: string | null }> } }>;
    };
    expect(ownerBatchBody.results.find((row) => row.account === owner.account)?.directory.devices[0]?.deviceLabel).toBe(
      "Travel laptop",
    );
    expect(
      ownerBatchBody.results.find((row) => row.account === stranger.account)?.directory.devices[0]?.deviceLabel,
    ).toBeNull();

    const publicGet = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${owner.account}`,
    });
    expect(publicGet.statusCode).toBe(200);
    expect(
      (publicGet.json() as { devices: Array<{ deviceLabel: string | null }> }).devices[0]?.deviceLabel,
    ).toBeNull();

    const publicBatch = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      payload: { accounts: [owner.account] },
    });
    expect(publicBatch.statusCode).toBe(200);
    expect(
      (
        publicBatch.json() as {
          results: Array<{ directory: { devices: Array<{ deviceLabel: string | null }> } }>;
        }
      ).results[0]?.directory.devices[0]?.deviceLabel,
    ).toBeNull();

    const strangerGet = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${owner.account}`,
      headers: { authorization: `Bearer ${stranger.tokens.access}` },
    });
    expect(strangerGet.statusCode).toBe(200);
    expect(
      (strangerGet.json() as { devices: Array<{ deviceLabel: string | null }> }).devices[0]?.deviceLabel,
    ).toBeNull();

    const strangerBatch = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      headers: { authorization: `Bearer ${stranger.tokens.access}` },
      payload: { accounts: [owner.account] },
    });
    expect(strangerBatch.statusCode).toBe(200);
    expect(
      (
        strangerBatch.json() as {
          results: Array<{ directory: { devices: Array<{ deviceLabel: string | null }> } }>;
        }
      ).results[0]?.directory.devices[0]?.deviceLabel,
    ).toBeNull();

    const invalidGet = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${owner.account}`,
      headers: { authorization: "Bearer not-a-valid-token" },
    });
    expect(invalidGet.statusCode).toBe(200);
    expect(
      (invalidGet.json() as { devices: Array<{ deviceLabel: string | null }> }).devices[0]?.deviceLabel,
    ).toBeNull();
  });
});
