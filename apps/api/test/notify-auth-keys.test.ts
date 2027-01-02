import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { eq } from "drizzle-orm";
import { encodeBase64Url } from "@gram/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { devices, notifyApiKeys } from "../src/db/schema.js";
import {
  buildDappRegistrationKeyProof,
  buildNotifyDeviceKeyMessage,
} from "../src/notify/crypto.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

const ADMIN_ACCOUNT = "0.0.9690555";
const DAPP_ACCOUNT = "0.0.5101";
const USER_ACCOUNT = "0.0.5102";
const OTHER_ACCOUNT = "0.0.5103";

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
  const pub = ed25519.getPublicKey(privKey);
  const sig = ed25519.sign(hederaPrefixed(text), privKey);
  return encodeSigMap(pub, sig);
}

function makeWallet(ctx: Awaited<ReturnType<typeof setupApi>>, account: string) {
  const { secretKey, publicKey } = ed25519.keygen();
  ctx.fakeRelay.setAccountKey(account, {
    type: "ED25519",
    keyHex: Buffer.from(publicKey).toString("hex"),
  });
  return { priv: secretKey, pub: publicKey };
}

async function setupApprovedDapp(ctx: Awaited<ReturnType<typeof setupApi>>) {
  const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
  const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
  const dappWallet = makeWallet(ctx, DAPP_ACCOUNT);
  const signKp = ed25519.keygen();
  const signPubB64 = encodeBase64Url(signKp.publicKey);

  const ch = (
    await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "BonzoFinance",
        domains: ["app.bonzo.finance"],
        signingPublicKey: signPubB64,
      },
    })
  ).json() as { challengeId: string; dappId: string; text: string };

  await ctx.app.inject({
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
  return { dappId: ch.dappId, dappWallet, adminLogin, adminWallet, regText: ch.text };
}

describe("Notifications API PR 2: dApp auth, key rotation/revoke, device notify keys & lookup (B7–B10, B16, B20)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("B7/B8/B9/B10: issues hashed API key, rotates, revokes by owner wallet, and enforces credential separation", async () => {
    const wellKnown = (input: Parameters<typeof fetch>[0]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://app.bonzo.finance/.well-known/gram-notify.json") {
        return Promise.resolve(
          new Response(JSON.stringify({ dappId: currentDappId, account: DAPP_ACCOUNT }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("no", { status: 404 }));
    };
    let currentDappId = "";
    const ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
      domainProofFetch: async (input, init) => {
        const rows = await ctx.db.query.notifyDapps.findMany();
        currentDappId = rows[0]?.dappId ?? "";
        return wellKnown(input);
      },
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const otherWallet = makeWallet(ctx, OTHER_ACCOUNT);
    const userDev = generateDevice();
    const userLogin = await issueAccess(ctx, USER_ACCOUNT, userDev);

    // 1. Issue API key via wallet challenge
    const ch1 = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/auth/challenge",
        payload: { dappId },
      })
    ).json() as { challengeId: string; text: string };

    // Wrong wallet fails with 401
    const badWallet = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: {
        challengeId: ch1.challengeId,
        walletSignature: signWallet(otherWallet.priv, ch1.text),
      },
    });
    expect(badWallet.statusCode).toBe(401);

    const issued1 = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys",
      payload: {
        challengeId: ch1.challengeId,
        walletSignature: signWallet(dappWallet.priv, ch1.text),
      },
    });
    expect(issued1.statusCode).toBe(201);
    const key1 = issued1.json() as { keyId: string; apiKey: string };
    expect(key1.apiKey).toMatch(/^gnk_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);

    // B7: DB row stores SHA-256 hash only, never plaintext apiKey
    const dbRow = await ctx.db
      .select()
      .from(notifyApiKeys)
      .where(eq(notifyApiKeys.keyId, key1.keyId));
    expect(dbRow[0]?.keyHash).toBeDefined();
    expect(dbRow[0]!.keyHash).not.toContain(key1.apiKey);
    expect(dbRow[0]!.keyHash).toMatch(/^[0-9a-f]{64}$/);

    // B9: Credential separation — user JWT rejected on dApp rotate, dApp key rejected on user/admin routes
    const userOnDapp = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/rotate",
      headers: { authorization: `Bearer ${userLogin.access}` },
      payload: {},
    });
    expect(userOnDapp.statusCode).toBe(401);

    const dappOnUser = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${key1.apiKey}` },
    });
    expect(dappOnUser.statusCode).toBe(401);

    const dappOnAdmin = await ctx.app.inject({
      method: "GET",
      url: "/v1/admin/notify/dapps",
      headers: { authorization: `Bearer ${key1.apiKey}` },
    });
    expect(dappOnAdmin.statusCode).toBe(404);

    // 2. Rotate key: old key immediately revoked -> 401
    const rotated = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/rotate",
      headers: { authorization: `Bearer ${key1.apiKey}` },
      payload: {},
    });
    expect(rotated.statusCode).toBe(201);
    const key2 = rotated.json() as { apiKey: string };

    const oldKeyAfterRotate = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/rotate",
      headers: { authorization: `Bearer ${key1.apiKey}` },
      payload: {},
    });
    expect(oldKeyAfterRotate.statusCode).toBe(401);

    // 3. B8: Owner wallet-signed revoke-all revokes key2; non-owner wallet fails
    const revCh = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/auth/revoke-challenge",
        payload: { dappId },
      })
    ).json() as { challengeId: string; text: string };

    const nonOwnerRevoke = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: {
        challengeId: revCh.challengeId,
        walletSignature: signWallet(otherWallet.priv, revCh.text),
      },
    });
    expect(nonOwnerRevoke.statusCode).toBe(401);

    const ownerRevoke = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/keys/revoke-all",
      payload: {
        challengeId: revCh.challengeId,
        walletSignature: signWallet(dappWallet.priv, revCh.text),
      },
    });
    expect(ownerRevoke.statusCode).toBe(200);
    expect(ownerRevoke.json()).toEqual({ revoked: 1 });

    // key2 is now rejected with identical 401 body
    const key2AfterRevoke = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/notify/auth/keys/current",
      headers: { authorization: `Bearer ${key2.apiKey}` },
    });
    expect(key2AfterRevoke.statusCode).toBe(401);
    expect(key2AfterRevoke.body).toBe(oldKeyAfterRotate.body);
  });

  it("B16/B20: publishes signed X25519 notify key, rejects small-order/wrong-device keys, lookup omits deviceLabel", async () => {
    let currentDappId = "";
    const ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
      domainProofFetch: async () => {
        const rows = await ctx.db.query.notifyDapps.findMany();
        currentDappId = rows[0]?.dappId ?? "";
        return new Response(JSON.stringify({ dappId: currentDappId, account: DAPP_ACCOUNT }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const { dappId, dappWallet } = await setupApprovedDapp(ctx);
    const authCh = (
      await ctx.app.inject({ method: "POST", url: "/v1/notify/auth/challenge", payload: { dappId } })
    ).json() as { challengeId: string; text: string };
    const apiKey = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/auth/keys",
        payload: {
          challengeId: authCh.challengeId,
          walletSignature: signWallet(dappWallet.priv, authCh.text),
        },
      })
    ).json().apiKey as string;

    const dev = generateDevice();
    const userLogin = await issueAccess(ctx, USER_ACCOUNT, dev);
    // Set a deviceLabel in DB to verify lookup strips it (B16)
    await ctx.db
      .update(devices)
      .set({ label: "Daniel's Secret Laptop" })
      .where(eq(devices.deviceId, dev.deviceId));

    // Reject all-zero X25519 key
    const zeroX = encodeBase64Url(new Uint8Array(32));
    const zeroSig = encodeBase64Url(
      ed25519.sign(
        buildNotifyDeviceKeyMessage({ account: USER_ACCOUNT, deviceId: dev.deviceId, publicKey: zeroX }),
        dev.secretKey,
      ),
    );
    const badX = await ctx.app.inject({
      method: "PUT",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${userLogin.access}` },
      payload: { publicKey: zeroX, signature: zeroSig },
    });
    expect(badX.statusCode).toBe(400);

    // Reject signature over a different deviceId
    const xPub = encodeBase64Url(x25519.keygen().publicKey);
    const wrongDevSig = encodeBase64Url(
      ed25519.sign(
        buildNotifyDeviceKeyMessage({ account: USER_ACCOUNT, deviceId: "0000000000000000", publicKey: xPub }),
        dev.secretKey,
      ),
    );
    const badSigRes = await ctx.app.inject({
      method: "PUT",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${userLogin.access}` },
      payload: { publicKey: xPub, signature: wrongDevSig },
    });
    expect(badSigRes.statusCode).toBe(400);

    // Valid PUT + GET
    const goodSig = encodeBase64Url(
      ed25519.sign(
        buildNotifyDeviceKeyMessage({ account: USER_ACCOUNT, deviceId: dev.deviceId, publicKey: xPub }),
        dev.secretKey,
      ),
    );
    const putOk = await ctx.app.inject({
      method: "PUT",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${userLogin.access}` },
      payload: { publicKey: xPub, signature: goodSig },
    });
    expect(putOk.statusCode).toBe(200);
    expect(putOk.json().deviceId).toBe(dev.deviceId);

    const getOwn = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/devices/current/key",
      headers: { authorization: `Bearer ${userLogin.access}` },
    });
    expect(getOwn.statusCode).toBe(200);
    expect(getOwn.json().publicKey).toBe(xPub);

    // Lookup returns device key and directory WITHOUT deviceLabel
    const lookup = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/recipients/${USER_ACCOUNT}`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(lookup.statusCode).toBe(200);
    const body = lookup.json() as {
      devices: { deviceId: string }[];
      directory: { devices: { deviceLabel?: string }[] };
    };
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]!.deviceId).toBe(dev.deviceId);
    expect(body.directory.devices.every((d) => d.deviceLabel === undefined)).toBe(true);
    expect(lookup.body).not.toContain("Secret Laptop");

    // Unknown recipient returns identical 404
    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/recipients/0.0.9999999",
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: { code: "NOT_FOUND", message: "not found" } });
  });
});
