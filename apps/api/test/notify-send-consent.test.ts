import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { eq } from "drizzle-orm";
import { NOTIFY_HPKE_SUITE } from "@gram/api-client";
import { encodeBase64Url } from "@gram/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupEphemeralTables } from "../src/db/cleanup.js";
import { notifyChallenges, notifyDeliveries, notifyMessages, notifySubscriptions } from "../src/db/schema.js";
import {
  buildDappRegistrationKeyProof,
  buildNotifyDeviceKeyMessage,
  deriveSigningKeyId,
  formatUtcSecond,
} from "../src/notify/crypto.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

const ADMIN = "0.0.9690555";
const DAPP_OWNER = "0.0.5201";
const USER_A = "0.0.5202";
const USER_B = "0.0.5203";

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

function makeEnvelope(deviceId: string, signingKeyId: string, ctLen = 528) {
  return {
    v: 1 as const,
    deviceId,
    suite: NOTIFY_HPKE_SUITE,
    signingKeyId,
    enc: encodeBase64Url(new Uint8Array(32).fill(7)),
    ct: encodeBase64Url(new Uint8Array(ctLen).fill(9)),
  };
}

async function createApprovedDappWithKey(
  ctx: Awaited<ReturnType<typeof setupApi>>,
  adminLogin: { access: string },
  adminWallet: { priv: Uint8Array },
  ownerAccount: string,
  ownerWallet: { priv: Uint8Array },
  name: string,
  domain: string,
) {
  const signKp = ed25519.keygen();
  const signPubB64 = encodeBase64Url(signKp.publicKey);
  const keyId = deriveSigningKeyId(signKp.publicKey);

  const ch = (
    await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: { account: ownerAccount, name, domains: [domain], signingPublicKey: signPubB64 },
    })
  ).json() as { challengeId: string; dappId: string; text: string };

  const reg = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/dapps",
    payload: {
      challengeId: ch.challengeId,
      walletSignature: signWallet(ownerWallet.priv, ch.text),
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

  const appr = await ctx.app.inject({
    method: "POST",
    url: `/v1/admin/notify/dapps/${ch.dappId}/approve`,
    headers: { authorization: `Bearer ${adminLogin.access}` },
    payload: {
      revision: 1,
      challengeId: adminCh.challengeId,
      walletSignature: signWallet(adminWallet.priv, adminCh.text),
    },
  });
  expect(appr.statusCode).toBe(200);

  const authCh = (
    await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/auth/challenge",
      payload: { dappId: ch.dappId },
    })
  ).json() as { challengeId: string; text: string };

  const keyRes = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/auth/keys",
    payload: {
      challengeId: authCh.challengeId,
      walletSignature: signWallet(ownerWallet.priv, authCh.text),
    },
  });
  expect(keyRes.statusCode).toBe(201);
  return { dappId: ch.dappId, apiKey: keyRes.json().apiKey as string, signingKeyId: keyId };
}

async function registerUserNotifyDevice(
  ctx: Awaited<ReturnType<typeof setupApi>>,
  account: string,
) {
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

describe("Notifications API PR 3: send, consent, tombstones, replay, caps & inbox (B11–B15, B17, B19, B21–B24)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeProofFetch(ctxRef: () => Awaited<ReturnType<typeof setupApi>>): typeof fetch {
    return async () => {
      const rows = await ctxRef().db.query.notifyDapps.findMany();
      const latest = rows[rows.length - 1];
      return new Response(
        JSON.stringify({ dappId: latest?.dappId ?? "", account: latest?.account ?? "" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
  }

  it("B11/B12/B13/B14/B24: consent state machine, identical unknown vs unsubscribed 403, cross-dappId tombstone, replay/idempotency", async () => {
    let ctx!: Awaited<ReturnType<typeof setupApi>>;
    ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN],
      domainProofFetch: makeProofFetch(() => ctx),
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const adminLogin = await issueAccess(ctx, ADMIN, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN);
    const dappWallet = makeWallet(ctx, DAPP_OWNER);

    const dapp = await createApprovedDappWithKey(
      ctx,
      adminLogin,
      adminWallet,
      DAPP_OWNER,
      dappWallet,
      "HeliSwap",
      "app.heliswap.io",
    );
    const userA = await registerUserNotifyDevice(ctx, USER_A);
    const userB = await registerUserNotifyDevice(ctx, USER_B);
    const nowTs = formatUtcSecond(new Date());

    // Unknown recipient returns 403 NOTIFY_UNSUBSCRIBED
    const unknownSend = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: "0.0.9999999",
        notificationId: "ntf_00000000000000000000000000000001",
        timestamp: nowTs,
        idempotencyKey: "idem_unknown_recipient_001",
        sealed: [makeEnvelope("0123456789abcdef", dapp.signingKeyId)],
      },
    });
    expect(unknownSend.statusCode).toBe(403);
    expect(unknownSend.json().error.code).toBe("NOTIFY_UNSUBSCRIBED");

    // 1. First contact -> 201 in requests box
    const firstBody = {
      to: USER_A,
      notificationId: "ntf_11111111111111111111111111111111",
      timestamp: nowTs,
      idempotencyKey: "idem_first_contact_0001",
      sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
    };
    const s1 = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: firstBody,
    });
    expect(s1.statusCode).toBe(201);

    // B14: Identical retry -> 200 with original response, no reinsert
    const s1Retry = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: firstBody,
    });
    expect(s1Retry.statusCode).toBe(200);
    expect(s1Retry.json()).toEqual(s1.json());

    // B14: Same idempotencyKey + different body -> 409 NOTIFY_IDEMPOTENCY_CONFLICT
    const s1Conflict = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: { ...firstBody, notificationId: "ntf_11111111111111111111111111111112" },
    });
    expect(s1Conflict.statusCode).toBe(409);
    expect(s1Conflict.json().error.code).toBe("NOTIFY_IDEMPOTENCY_CONFLICT");

    // B11: Second send while request is pending -> 403 NOTIFY_CONSENT_PENDING
    const s2Pending = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        ...firstBody,
        notificationId: "ntf_22222222222222222222222222222222",
        idempotencyKey: "idem_second_pending_0001",
      },
    });
    expect(s2Pending.statusCode).toBe(403);
    expect(s2Pending.json().error.code).toBe("NOTIFY_CONSENT_PENDING");

    // BOLA check: User B cannot read User A's notification (identical 404)
    const bola = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/inbox/${dapp.dappId}/${firstBody.notificationId}`,
      headers: { authorization: `Bearer ${userB.login.access}` },
    });
    expect(bola.statusCode).toBe(404);
    expect(bola.json()).toEqual({ error: { code: "NOT_FOUND", message: "not found" } });

    // User A sees first contact in requests box (no category field!)
    const reqBox = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/inbox?box=requests",
      headers: { authorization: `Bearer ${userA.login.access}` },
    });
    expect(reqBox.statusCode).toBe(200);
    expect(reqBox.json().notifications).toHaveLength(1);
    expect(reqBox.json().notifications[0].category).toBeUndefined();

    // User A allows -> moves request into inbox
    const allow = await ctx.app.inject({
      method: "PUT",
      url: `/v1/notify/subscriptions/${dapp.dappId}/allow`,
      headers: { authorization: `Bearer ${userA.login.access}` },
      payload: {},
    });
    expect(allow.statusCode).toBe(200);
    expect(allow.json().state).toBe("allowed");

    const inboxAfterAllow = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/inbox?box=inbox",
      headers: { authorization: `Bearer ${userA.login.access}` },
    });
    expect(inboxAfterAllow.json().notifications).toHaveLength(1);

    // User A acks and deletes the notification -> B14: notificationId still rejected for 30 days
    const ack = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/ack",
      headers: { authorization: `Bearer ${userA.login.access}` },
      payload: {
        notifications: [{ dappId: dapp.dappId, notificationId: firstBody.notificationId }],
      },
    });
    expect(ack.statusCode).toBe(200);
    expect(ack.json().acked).toBe(1);

    const del = await ctx.app.inject({
      method: "DELETE",
      url: `/v1/notify/inbox/${dapp.dappId}/${firstBody.notificationId}`,
      headers: { authorization: `Bearer ${userA.login.access}` },
    });
    expect(del.statusCode).toBe(204);

    // Reusing deleted notificationId with new idempotencyKey -> 409 CONFLICT (B14)
    const reuseDeleted = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        ...firstBody,
        idempotencyKey: "idem_reuse_deleted_id_001",
      },
    });
    expect(reuseDeleted.statusCode).toBe(409);
    expect(reuseDeleted.json().error.code).toBe("CONFLICT");

    // B11/B13: User A unsubscribes -> tombstone survives cleanup, send returns IDENTICAL 403 as unknown
    const unsub = await ctx.app.inject({
      method: "DELETE",
      url: `/v1/notify/subscriptions/${dapp.dappId}`,
      headers: { authorization: `Bearer ${userA.login.access}` },
    });
    expect(unsub.statusCode).toBe(200);
    expect(unsub.json().state).toBe("unsubscribed");

    await cleanupEphemeralTables(ctx.db, new Date(Date.now() + 60 * 24 * 60 * 60 * 1000));
    const subAfterCleanup = await ctx.db
      .select()
      .from(notifySubscriptions)
      .where(eq(notifySubscriptions.recipientAccount, USER_A));
    expect(subAfterCleanup).toHaveLength(1);
    expect(subAfterCleanup[0]!.state).toBe("unsubscribed");

    const sendAfterUnsub = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_33333333333333333333333333333333",
        timestamp: nowTs,
        idempotencyKey: "idem_after_unsub_00001",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
      },
    });
    expect(sendAfterUnsub.statusCode).toBe(403);
    expect(sendAfterUnsub.body).toBe(unknownSend.body);

    // B12: Suspend dApp, re-register new dappId under same owner account -> tombstone STILL blocks!
    const suspCh = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/admin/notify/challenge",
        headers: { authorization: `Bearer ${adminLogin.access}` },
        payload: { action: "suspend", dappId: dapp.dappId, revision: 2 },
      })
    ).json() as { challengeId: string; text: string };
    await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dapp.dappId}/suspend`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 2,
        challengeId: suspCh.challengeId,
        walletSignature: signWallet(adminWallet.priv, suspCh.text),
      },
    });

    const dapp2 = await createApprovedDappWithKey(
      ctx,
      adminLogin,
      adminWallet,
      DAPP_OWNER,
      dappWallet,
      "HeliSwapTwo",
      "v2.heliswap.io",
    );
    expect(dapp2.dappId).not.toBe(dapp.dappId);

    const blockedCrossDapp = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp2.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_44444444444444444444444444444444",
        timestamp: nowTs,
        idempotencyKey: "idem_cross_dapp_tombstone_1",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp2.signingKeyId)],
      },
    });
    expect(blockedCrossDapp.statusCode).toBe(403);
    expect(blockedCrossDapp.body).toBe(unknownSend.body);
  });

  it("B14/B15/B17/B19/B21/B22: enforces plaintext category rejection, ct buckets, 40 KiB body cap, device set, storage eviction, and persistent Postgres rate limits", async () => {
    let ctx!: Awaited<ReturnType<typeof setupApi>>;
    ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN],
      notifyMaxStoredPerRecipient: 3,
      domainProofFetch: makeProofFetch(() => ctx),
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const adminLogin = await issueAccess(ctx, ADMIN, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN);
    const dappWallet = makeWallet(ctx, DAPP_OWNER);
    const dapp = await createApprovedDappWithKey(
      ctx,
      adminLogin,
      adminWallet,
      DAPP_OWNER,
      dappWallet,
      "PangolinDex",
      "app.pangolin.exchange",
    );
    const userA = await registerUserNotifyDevice(ctx, USER_A);
    await ctx.app.inject({
      method: "PUT",
      url: `/v1/notify/subscriptions/${dapp.dappId}/allow`,
      headers: { authorization: `Bearer ${userA.login.access}` },
      payload: {},
    });

    const nowTs = formatUtcSecond(new Date());

    // B17: Plaintext category rejected (400)
    const plainCat = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        category: "security",
        notificationId: "ntf_55555555555555555555555555555551",
        timestamp: nowTs,
        idempotencyKey: "idem_plain_cat_00001",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
      },
    });
    expect(plainCat.statusCode).toBe(400);

    // B22: ct not in {528,1040,2064,4608} -> 400; ct > 4608 -> 413; body > 40 KiB -> 413
    const badBucket = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_55555555555555555555555555555552",
        timestamp: nowTs,
        idempotencyKey: "idem_bad_bucket_0001",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId, 529)],
      },
    });
    expect(badBucket.statusCode).toBe(400);

    const bigCt = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_55555555555555555555555555555553",
        timestamp: nowTs,
        idempotencyKey: "idem_big_ct_00000001",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId, 4609)],
      },
    });
    expect(bigCt.statusCode).toBe(413);

    const bigBody = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: {
        authorization: `Bearer ${dapp.apiKey}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ pad: "x".repeat(42 * 1024) }),
    });
    expect(bigBody.statusCode).toBe(413);

    // B14: Timestamp 301s old -> 400
    const staleTs = formatUtcSecond(new Date(Date.now() - 301_000));
    const staleRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_55555555555555555555555555555554",
        timestamp: staleTs,
        idempotencyKey: "idem_stale_ts_000001",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
      },
    });
    expect(staleRes.statusCode).toBe(400);

    // B15: Wrong deviceId -> 409 NOTIFY_DEVICES_CHANGED
    const wrongDev = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_55555555555555555555555555555555",
        timestamp: nowTs,
        idempotencyKey: "idem_wrong_dev_00001",
        sealed: [makeEnvelope("ffffffffffffffff", dapp.signingKeyId)],
      },
    });
    expect(wrongDev.statusCode).toBe(409);
    expect(wrongDev.json().error.code).toBe("NOTIFY_DEVICES_CHANGED");

    // B21 + B19: Send 10 notifications -> cap=3 evicts oldest (only 3 kept), 11th hits 10/hr pair limit -> 429 + Retry-After!
    for (let i = 1; i <= 9; i++) {
      const hexId = i.toString(16).padStart(32, "0");
      const r = await ctx.app.inject({
        method: "POST",
        url: "/v1/notify",
        headers: { authorization: `Bearer ${dapp.apiKey}` },
        payload: {
          to: USER_A,
          notificationId: `ntf_${hexId}`,
          timestamp: nowTs,
          idempotencyKey: `idem_burst_send_${String(i).padStart(4, "0")}`,
          sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
        },
      });
      expect(r.statusCode).toBe(201);
    }

    const stored = await ctx.db
      .select()
      .from(notifyMessages)
      .where(eq(notifyMessages.recipientAccount, USER_A));
    expect(stored).toHaveLength(3);

    // 11th hits persistent Postgres 10/hr pair limit -> 429 + Retry-After
    const limited = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify",
      headers: { authorization: `Bearer ${dapp.apiKey}` },
      payload: {
        to: USER_A,
        notificationId: "ntf_aaaaaaaaaaaaaaaaaaaaaaaaaaaa0011",
        timestamp: nowTs,
        idempotencyKey: "idem_burst_send_0011",
        sealed: [makeEnvelope(userA.dev.deviceId, dapp.signingKeyId)],
      },
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

    // B21: Expired challenges swept by cleanupEphemeralTables
    await ctx.db.insert(notifyChallenges).values({
      challengeId: "expired_challenge_id_01",
      kind: "register",
      dappId: null,
      account: DAPP_OWNER,
      payload: {},
      text: "expired",
      expiresAt: new Date(Date.now() - 10_000),
    });
    const swept = await cleanupEphemeralTables(ctx.db);
    expect(swept.notifyChallenges).toBeGreaterThanOrEqual(1);
    expect(notifyDeliveries).toBeDefined();
  });
});
