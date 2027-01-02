import {
  EnvelopeKind,
  buildRevocationText,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  notifyApiKeys,
  notifyChallenges,
  notifyDapps,
  notifyDeliveries,
  notifyMessages,
  notifyDeviceKeys,
  notifyRateLimits,
  notifySubscriptions,
} from "../src/db/schema.js";
import { buildDappRegistrationKeyProof, buildNotifyDeviceKeyMessage } from "../src/notify/crypto.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

const ADMIN_ACCOUNT = "0.0.9690555";
const DAPP_ACCOUNT = "0.0.5401";
const USER_ACCOUNT = "0.0.5402";
const OTHER_ACCOUNT = "0.0.5403";

type Ctx = Awaited<ReturnType<typeof setupApi>>;

function hederaPrefixed(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`\x19Hedera Signed Message:\n${body.byteLength}`);
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header, 0);
  out.set(body, header.byteLength);
  return out;
}

function encodeSigMap(pubKey: Uint8Array, sig: Uint8Array): string {
  const prefix = pubKey.subarray(0, 6);
  const pairLen = 2 + prefix.length + 2 + sig.length;
  const out = new Uint8Array(2 + pairLen);
  let pos = 0;
  out[pos++] = 0x0a;
  out[pos++] = pairLen;
  out[pos++] = 0x0a;
  out[pos++] = prefix.length;
  out.set(prefix, pos);
  pos += prefix.length;
  out[pos++] = 0x1a;
  out[pos++] = sig.length;
  out.set(sig, pos);
  return encodeBase64Url(out);
}

function signWallet(privKey: Uint8Array, text: string): string {
  return encodeSigMap(ed25519.getPublicKey(privKey), ed25519.sign(hederaPrefixed(text), privKey));
}

function makeWallet(ctx: Ctx, account: string) {
  const { secretKey, publicKey } = ed25519.keygen();
  ctx.fakeRelay.setAccountKey(account, {
    type: "ED25519",
    keyHex: Buffer.from(publicKey).toString("hex"),
  });
  return { priv: secretKey, pub: publicKey };
}

async function setupApprovedDapp(ctx: Ctx, name = "BonzoFinance", account = DAPP_ACCOUNT) {
  const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
  const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
  const dappWallet = makeWallet(ctx, account);
  const signKp = ed25519.keygen();
  const ch = (
    await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account,
        name,
        domains: ["app.bonzo.finance"],
        signingPublicKey: encodeBase64Url(signKp.publicKey),
      },
    })
  ).json() as { challengeId: string; dappId: string; text: string };
  const reg = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/dapps",
    payload: {
      challengeId: ch.challengeId,
      walletSignature: signWallet(dappWallet.priv, ch.text),
      signingKeySignature: encodeBase64Url(
        ed25519.sign(buildDappRegistrationKeyProof(ch.text), signKp.secretKey),
      ),
    },
  });
  expect(reg.statusCode).toBe(201);
  const adminCh = (
    await ctx.app.inject({
      method: "POST",
      url: "/v1/admin/notify/challenge",
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: { action: "approve", dappId: ch.dappId, revision: 1 },
    })
  ).json() as { challengeId: string; text: string };
  const approved = await ctx.app.inject({
    method: "POST",
    url: `/v1/admin/notify/dapps/${ch.dappId}/approve`,
    headers: { authorization: `Bearer ${adminLogin.access}` },
    payload: {
      revision: 1,
      challengeId: adminCh.challengeId,
      walletSignature: signWallet(adminWallet.priv, adminCh.text),
    },
  });
  expect(approved.statusCode).toBe(200);
  return { dappId: ch.dappId, dappWallet, adminLogin, adminWallet, regChallenge: ch };
}

async function issueKey(ctx: Ctx, dappId: string, wallet: { priv: Uint8Array }) {
  const ch = (
    await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/challenge", payload: { dappId } })
  ).json() as { challengeId: string; text: string };
  const res = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/auth/keys",
    payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text) },
  });
  return { ch, res, apiKey: res.json().apiKey as string | undefined };
}

async function publishNotifyKey(ctx: Ctx, account: string) {
  const dev = generateDevice();
  const login = await issueAccess(ctx, account, dev);
  const xPub = encodeBase64Url(x25519.keygen().publicKey);
  const sig = encodeBase64Url(
    ed25519.sign(
      buildNotifyDeviceKeyMessage({ account, deviceId: dev.deviceId, publicKey: xPub }),
      dev.secretKey,
    ),
  );
  const put = await ctx.app.inject({
    method: "PUT",
    url: "/v1/notify/devices/current/key",
    headers: { authorization: `Bearer ${login.access}` },
    payload: { publicKey: xPub, signature: sig },
  });
  expect(put.statusCode).toBe(200);
  return { dev, login };
}

function revokeSelfEnvelope(ctx: Ctx, account: string, dev: ReturnType<typeof generateDevice>): string {
  const text = buildRevocationText({
    network: "mainnet",
    account,
    deviceId: dev.deviceId,
    deviceSigningKeyHex: Buffer.from(dev.publicKey).toString("hex"),
    dirTopic: ctx.runtime.directoryTopic,
    issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    nonce: "cd".repeat(16),
  });
  const sig = ed25519.sign(deviceRevokeSigningBytes(text), dev.secretKey);
  const body = encodeKeyRevokeBody({
    v: 1,
    by: "device",
    signerDeviceId: dev.deviceId,
    text,
    sig: encodeBase64Url(sig),
  });
  return encodeBase64Url(encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }));
}

describe("Notifications API PR 2 coverage: dApp keys, credential separation, device keys, lookup", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(enabled = true) {
    const ctx = await setupApi({
      notifyApiEnabled: enabled,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
      domainProofFetch: async () => {
        const rows = await ctx.db.query.notifyDapps.findMany();
        const latest = rows[rows.length - 1];
        return new Response(JSON.stringify({ dappId: latest?.dappId ?? "", account: latest?.account ?? "" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });
    return ctx;
  }

  it("B24 flag off: every PR 2 notify route returns the identical 404 envelope", async () => {
    const ctx = await setup(false);
    const baseline = await ctx.app.inject({ method: "GET", url: "/v1/does-not-exist" });
    const id = "dapp_00000000000000000000000000000000";
    const routes: Array<["GET" | "POST" | "PUT" | "DELETE", string]> = [
      ["POST", "/v1/notify/auth/challenge"],
      ["POST", "/v1/notify/auth/keys"],
      ["POST", "/v1/notify/auth/keys/rotate"],
      ["DELETE", "/v1/notify/auth/keys/current"],
      ["POST", "/v1/notify/auth/revoke-challenge"],
      ["POST", "/v1/notify/auth/keys/revoke-all"],
      ["PUT", "/v1/notify/devices/current/key"],
      ["GET", "/v1/notify/devices/current/key"],
      ["GET", "/v1/notify/recipients/0.0.1"],
      ["POST", "/v1/notify/registry/challenge"],
      ["POST", "/v1/notify/dapps"],
      ["GET", `/v1/notify/dapps/${id}`],
      ["GET", "/v1/admin/notify/dapps"],
      ["GET", "/v1/admin/notify/audit"],
      ["POST", "/v1/admin/notify/challenge"],
      ["POST", `/v1/admin/notify/dapps/${id}/approve`],
      ["POST", `/v1/admin/notify/dapps/${id}/reject`],
      ["POST", `/v1/admin/notify/dapps/${id}/suspend`],
    ];
    for (const [method, url] of routes) {
      const res = await ctx.app.inject({
        method,
        url,
        payload: method === "GET" || method === "DELETE" ? undefined : {},
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.body, `${method} ${url}`).toBe(baseline.body);
    }
  });

  it("B7 API keys: stores only a SHA-256 hash, second issuance revokes the first, expired/rotated/revoked/suspended keys share one 401 body", async () => {
    const ctx = await setup();
    const { dappId, dappWallet, adminLogin, adminWallet } = await setupApprovedDapp(ctx);

    const first = await issueKey(ctx, dappId, dappWallet);
    expect(first.res.statusCode).toBe(201);
    const key1 = first.apiKey!;
    expect(key1).toMatch(/^gnk_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);

    const rows1 = await ctx.db.select().from(notifyApiKeys).where(eq(notifyApiKeys.dappId, dappId));
    expect(rows1).toHaveLength(1);
    expect(rows1[0]!.keyHash).toMatch(/^[0-9a-f]{64}$/);
    const secret = key1.split(".")[1]!;
    expect(JSON.stringify(rows1)).not.toContain(secret);
    const ttlDays = (rows1[0]!.expiresAt.getTime() - rows1[0]!.createdAt.getTime()) / 86_400_000;
    expect(Math.round(ttlDays)).toBe(90);

    const probe = (apiKey: string) =>
      ctx.app.inject({
        method: "GET",
        url: "/v1/notify/recipients/0.0.9999999",
        headers: { authorization: `Bearer ${apiKey}` },
      });
    // Valid key on unknown recipient: 404 (auth passed)
    expect((await probe(key1)).statusCode).toBe(404);

    // Wrong secret with a real keyId fails
    const forged = `${key1.split(".")[0]}.${"A".repeat(43)}`;
    const forgedRes = await probe(forged);
    expect(forgedRes.statusCode).toBe(401);

    // Second issuance revokes the first; only one active key remains
    const second = await issueKey(ctx, dappId, dappWallet);
    expect(second.res.statusCode).toBe(201);
    const key2 = second.apiKey!;
    const active = (await ctx.db.select().from(notifyApiKeys).where(eq(notifyApiKeys.dappId, dappId))).filter(
      (r) => r.revokedAt === null,
    );
    expect(active).toHaveLength(1);
    const revokedByReissue = await probe(key1);
    expect(revokedByReissue.statusCode).toBe(401);
    expect(revokedByReissue.body).toBe(forgedRes.body);

    // Rotated key
    const rotated = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/rotate",
      headers: { authorization: `Bearer ${key2}` },
      payload: {},
    });
    expect(rotated.statusCode).toBe(201);
    const key3 = rotated.json().apiKey as string;
    const rotatedOld = await probe(key2);
    expect(rotatedOld.statusCode).toBe(401);
    expect(rotatedOld.body).toBe(forgedRes.body);

    // Expired key
    await ctx.db
      .update(notifyApiKeys)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(notifyApiKeys.dappId, dappId));
    const expired = await probe(key3);
    expect(expired.statusCode).toBe(401);
    expect(expired.body).toBe(forgedRes.body);
    await ctx.db
      .update(notifyApiKeys)
      .set({ expiresAt: new Date(Date.now() + 86_400_000) })
      .where(eq(notifyApiKeys.dappId, dappId));
    expect((await probe(key3)).statusCode).toBe(404);

    // Revoke current
    const del = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/notify/auth/keys/current",
      headers: { authorization: `Bearer ${key3}` },
    });
    expect(del.statusCode).toBe(204);
    const afterRevoke = await probe(key3);
    expect(afterRevoke.statusCode).toBe(401);
    expect(afterRevoke.body).toBe(forgedRes.body);

    // Suspended dApp: key stops working with the same 401
    const fourth = await issueKey(ctx, dappId, dappWallet);
    const key4 = fourth.apiKey!;
    expect((await probe(key4)).statusCode).toBe(404);
    const suspCh = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/admin/notify/challenge",
        headers: { authorization: `Bearer ${adminLogin.access}` },
        payload: { action: "suspend", dappId, revision: 2 },
      })
    ).json() as { challengeId: string; text: string };
    const susp = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dappId}/suspend`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 2,
        challengeId: suspCh.challengeId,
        walletSignature: signWallet(adminWallet.priv, suspCh.text),
      },
    });
    expect(susp.statusCode).toBe(200);
    const suspended = await probe(key4);
    expect(suspended.statusCode).toBe(401);
    expect(suspended.body).toBe(forgedRes.body);
  });

  it("B8 key revoke-all: owner wallet signature revokes every key, another account's signature fails, challenge is single-use", async () => {
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const otherWallet = makeWallet(ctx, OTHER_ACCOUNT);
    const issued = await issueKey(ctx, dappId, dappWallet);
    const key1 = issued.apiKey!;
    const rotated = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/rotate",
      headers: { authorization: `Bearer ${key1}` },
      payload: {},
    });
    const key2 = rotated.json().apiKey as string;

    const revCh = (
      await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/revoke-challenge", payload: { dappId } })
    ).json() as { challengeId: string; text: string };

    const nonOwner = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: { challengeId: revCh.challengeId, walletSignature: signWallet(otherWallet.priv, revCh.text) },
    });
    expect(nonOwner.statusCode).toBe(401);

    const owner = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: { challengeId: revCh.challengeId, walletSignature: signWallet(dappWallet.priv, revCh.text) },
    });
    expect(owner.statusCode).toBe(200);
    const active = (await ctx.db.select().from(notifyApiKeys).where(eq(notifyApiKeys.dappId, dappId))).filter(
      (r) => r.revokedAt === null,
    );
    expect(active).toHaveLength(0);

    for (const k of [key1, key2]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/auth/keys/rotate",
        headers: { authorization: `Bearer ${k}` },
        payload: {},
      });
      expect(res.statusCode).toBe(401);
    }

    const replay = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: { challengeId: revCh.challengeId, walletSignature: signWallet(dappWallet.priv, revCh.text) },
    });
    expect(replay.statusCode).toBe(401);

    // Expired revoke-all challenge fails
    const fresh = await issueKey(ctx, dappId, dappWallet);
    expect(fresh.res.statusCode).toBe(201);
    const expCh = (
      await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/revoke-challenge", payload: { dappId } })
    ).json() as { challengeId: string; text: string };
    await ctx.db
      .update(notifyChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(notifyChallenges.challengeId, expCh.challengeId));
    const expired = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: { challengeId: expCh.challengeId, walletSignature: signWallet(dappWallet.priv, expCh.text) },
    });
    expect(expired.statusCode).toBe(401);
  });

  it("B9 credential separation: user and admin JWTs are rejected on dApp routes, dApp keys are rejected on user and admin routes", async () => {
    const ctx = await setup();
    const { dappId, dappWallet, adminLogin } = await setupApprovedDapp(ctx);
    const apiKey = (await issueKey(ctx, dappId, dappWallet)).apiKey!;
    const userLogin = await issueAccess(ctx, USER_ACCOUNT, generateDevice());

    const dappRoutes: Array<["GET" | "POST" | "DELETE", string]> = [
      ["POST", "/v1/notify/auth/keys/rotate"],
      ["DELETE", "/v1/notify/auth/keys/current"],
      ["GET", "/v1/notify/recipients/0.0.9999999"],
    ];
    for (const [method, url] of dappRoutes) {
      for (const jwt of [userLogin.access, adminLogin.access]) {
        const res = await ctx.app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${jwt}` },
          payload: method === "POST" ? {} : undefined,
        });
        expect(res.statusCode, `${method} ${url}`).toBe(401);
      }
    }

    for (const url of ["/v1/notify/devices/current/key"]) {
      const res = await ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${apiKey}` } });
      expect(res.statusCode, url).toBe(401);
    }
    const put = await ctx.app.inject({
      method: "PUT",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { publicKey: encodeBase64Url(x25519.keygen().publicKey), signature: encodeBase64Url(new Uint8Array(64)) },
    });
    expect(put.statusCode).toBe(401);

    for (const url of ["/v1/admin/notify/dapps", "/v1/admin/notify/audit"]) {
      const res = await ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${apiKey}` } });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it("B10 signature hygiene: registration signature replayed as key issuance fails, reused and expired key-issuance challenges fail", async () => {
    const ctx = await setup();
    const { dappId, dappWallet, regChallenge } = await setupApprovedDapp(ctx);

    // Registration challenge id + its wallet signature cannot issue a key
    const replayReg = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: {
        challengeId: regChallenge.challengeId,
        walletSignature: signWallet(dappWallet.priv, regChallenge.text),
      },
    });
    expect(replayReg.statusCode).toBe(401);

    // Key-issuance challenge signed over the registration text fails
    const ch = (
      await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/challenge", payload: { dappId } })
    ).json() as { challengeId: string; text: string };
    expect(ch.text).not.toBe(regChallenge.text);
    const wrongText = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(dappWallet.priv, regChallenge.text) },
    });
    expect(wrongText.statusCode).toBe(401);

    const ok = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(dappWallet.priv, ch.text) },
    });
    expect(ok.statusCode).toBe(201);
    const reused = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(dappWallet.priv, ch.text) },
    });
    expect(reused.statusCode).toBe(401);

    const ch2 = (
      await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/challenge", payload: { dappId } })
    ).json() as { challengeId: string; text: string };
    await ctx.db
      .update(notifyChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(notifyChallenges.challengeId, ch2.challengeId));
    const expired = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: { challengeId: ch2.challengeId, walletSignature: signWallet(dappWallet.priv, ch2.text) },
    });
    expect(expired.statusCode).toBe(401);
  });

  it("B16 recipient keys: key signed for another device is rejected, lookup omits deviceLabel, revoked device disappears and its notify key and ciphertexts are deleted", async () => {
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const apiKey = (await issueKey(ctx, dappId, dappWallet)).apiKey!;
    const { dev, login } = await publishNotifyKey(ctx, USER_ACCOUNT);

    const lookup = () =>
      ctx.app.inject({
        method: "GET",
        url: `/v1/notify/recipients/${USER_ACCOUNT}`,
        headers: { authorization: `Bearer ${apiKey}` },
      });
    const before = await lookup();
    expect(before.statusCode).toBe(200);
    expect(before.body).not.toContain("deviceLabel");
    expect((before.json().devices as unknown[]).length).toBe(1);

    // Seed a stored ciphertext for this device
    const now = new Date();
    await ctx.db.insert(notifyMessages).values({
      dappId,
      notificationId: "ntf_00000000000000000000000000000001",
      recipientAccount: USER_ACCOUNT,
      box: "inbox",
      senderTimestamp: now,
      acceptedAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });
    await ctx.db.insert(notifyDeliveries).values({
      dappId,
      notificationId: "ntf_00000000000000000000000000000001",
      recipientAccount: USER_ACCOUNT,
      deviceId: dev.deviceId,
      envelope: { v: 1 },
      acceptedAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
    });

    const revoke = await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${login.access}` },
      payload: { envelope: revokeSelfEnvelope(ctx, USER_ACCOUNT, dev) },
    });
    expect(revoke.statusCode).toBe(200);

    const keys = await ctx.db
      .select()
      .from(notifyDeviceKeys)
      .where(and(eq(notifyDeviceKeys.account, USER_ACCOUNT), eq(notifyDeviceKeys.deviceId, dev.deviceId)));
    expect(keys).toHaveLength(0);
    const deliveries = await ctx.db
      .select()
      .from(notifyDeliveries)
      .where(and(eq(notifyDeliveries.recipientAccount, USER_ACCOUNT), eq(notifyDeliveries.deviceId, dev.deviceId)));
    expect(deliveries).toHaveLength(0);

    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/recipients/0.0.9999999",
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const after = await lookup();
    expect(after.statusCode).toBe(404);
    expect(after.body).toBe(missing.body);
  });

  it("B16 device revoke cleans up notify keys: revoke-self removes the device notify key while other devices keep theirs", async () => {
    const ctx = await setup();
    const a = await publishNotifyKey(ctx, USER_ACCOUNT);
    const b = await publishNotifyKey(ctx, USER_ACCOUNT);
    expect(a.dev.deviceId).not.toBe(b.dev.deviceId);

    const revoke = await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${a.login.access}` },
      payload: { envelope: revokeSelfEnvelope(ctx, USER_ACCOUNT, a.dev) },
    });
    expect(revoke.statusCode).toBe(200);

    const remaining = await ctx.db
      .select()
      .from(notifyDeviceKeys)
      .where(eq(notifyDeviceKeys.account, USER_ACCOUNT));
    expect(remaining.map((r) => r.deviceId)).toEqual([b.dev.deviceId]);

    const revokedOwn = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${a.login.access}` },
    });
    expect(revokedOwn.statusCode).toBe(401);
  });

  it("B24 lookup identical 404: unknown recipient and unsubscribed recipient return byte-equal 404 bodies", async () => {
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const apiKey = (await issueKey(ctx, dappId, dappWallet)).apiKey!;
    await publishNotifyKey(ctx, USER_ACCOUNT);
    await publishNotifyKey(ctx, OTHER_ACCOUNT);

    await ctx.db.insert(notifySubscriptions).values({
      recipientAccount: OTHER_ACCOUNT,
      dappId,
      dappOwnerAccount: DAPP_ACCOUNT,
      state: "unsubscribed",
      updatedAt: new Date(),
    });

    const unknown = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/recipients/0.0.9999999",
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const unsub = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/recipients/${OTHER_ACCOUNT}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    const known = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/recipients/${USER_ACCOUNT}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(known.statusCode).toBe(200);
    expect(unknown.statusCode).toBe(404);
    expect(unsub.statusCode).toBe(404);
    expect(unsub.body).toBe(unknown.body);
  });

  it("B20 lookup abuse cap: lookup 5,001 of the day returns 429 with Retry-After, and the daily count is kept in Postgres", async () => {
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const apiKey = (await issueKey(ctx, dappId, dappWallet)).apiKey!;
    await publishNotifyKey(ctx, USER_ACCOUNT);

    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    await ctx.db.insert(notifyRateLimits).values({
      bucketKey: `notify:dapp-lookup-day:${dappId}`,
      windowStart: dayStart,
      count: 5000,
      expiresAt: new Date(dayStart.getTime() + 86_400_000),
    });
    const capped = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/recipients/${USER_ACCOUNT}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(capped.statusCode).toBe(429);
    expect(Number(capped.headers["retry-after"])).toBeGreaterThan(0);

    const row = await ctx.db
      .select()
      .from(notifyRateLimits)
      .where(eq(notifyRateLimits.bucketKey, `notify:dapp-lookup-day:${dappId}`));
    expect(row[0]!.count).toBe(5001);
  });

  it("B20 lookup minute limit: lookup 121 within a minute returns 429 with Retry-After", async () => {
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const apiKey = (await issueKey(ctx, dappId, dappWallet)).apiKey!;
    const minuteStart = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    await ctx.db.insert(notifyRateLimits).values({
      bucketKey: `notify:dapp-lookup-min:${dappId}`,
      windowStart: minuteStart,
      count: 120,
      expiresAt: new Date(minuteStart.getTime() + 60_000),
    });
    const capped = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/recipients/0.0.9999999",
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(capped.statusCode).toBe(429);
    expect(Number(capped.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("B23 logging: captured logs from key issuance contain no API key, wallet signature or challenge text", async () => {
    const captured = (globalThis as Record<string, unknown>).__gramCapturedLogs as string[] | undefined;
    expect(captured).toBeDefined();
    const ctx = await setup();
    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    ctx.app.log.level = "info";
    const start = captured!.length;
    const issued = await issueKey(ctx, dappId, dappWallet);
    expect(issued.res.statusCode).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    const logs = captured!.slice(start).join("");
    expect(logs).toContain("/v1/notify/auth/keys");
    expect(logs).not.toContain(issued.apiKey!);
    expect(logs).not.toContain(issued.apiKey!.split(".")[1]!);
    expect(logs).not.toContain(signWallet(dappWallet.priv, issued.ch.text));
    const nonceLine = issued.ch.text.split("\n").find((l) => l.startsWith("nonce: "));
    expect(nonceLine).toBeDefined();
    expect(logs).not.toContain(nonceLine!.slice("nonce: ".length));
    void notifyDapps;
  });
});
