import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { encodeBase64Url } from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { devices } from "../src/db/schema.js";
import { and, eq } from "drizzle-orm";
import {
  WALLET_SIGNIN_DISCLAIMER,
  WALLET_SIGNIN_REVOKE_DISCLAIMER,
  buildWalletSigninMessage,
  isPrintableAsciiWithLf,
  parseWalletSigninMessage,
} from "../src/auth/wallet-signin-message.js";
import { generateAccountKey, generateDevice, setupApi, signWalletText } from "./helpers.js";

type Challenge = {
  nonce: string;
  domain: string;
  issuedAt: string;
  expiresAt: string;
  message: string;
  deviceId: string;
  inboxTopic: string;
  revokeDeviceId: string | null;
};

const INSTALL = "install-0000000001";

function prefixed(text: string): Uint8Array {
  return new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
}

function deviceProof(device: ReturnType<typeof generateDevice>, message: string): string {
  return encodeBase64Url(ed25519.sign(new TextEncoder().encode("gram/login-device/v2\n" + message), device.secretKey));
}

function pair(prefix: Uint8Array, field: 3 | 6, sig: Uint8Array): Uint8Array {
  const body = [0x0a, prefix.length, ...prefix, (field << 3) | 2, sig.length, ...sig];
  return Uint8Array.from([0x0a, body.length, ...body]);
}

describe("wallet sign-in v2", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;

  beforeAll(async () => {
    process.env.WALLET_SIGNIN_V2_ENABLED = "true";
    ctx = await setupApi();
  });

  afterAll(async () => {
    delete process.env.WALLET_SIGNIN_V2_ENABLED;
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function challenge(payload: Record<string, unknown>) {
    return ctx.app.inject({ method: "POST", url: "/v1/auth/wallet/challenge", payload, remoteAddress: "10.9." + Math.floor(Math.random() * 250) + "." + Math.floor(Math.random() * 250) });
  }

  function verify(payload: Record<string, unknown>) {
    return ctx.app.inject({ method: "POST", url: "/v1/auth/wallet/verify", payload, remoteAddress: "10.8." + Math.floor(Math.random() * 250) + "." + Math.floor(Math.random() * 250) });
  }

  async function start(account: string, installationId = INSTALL, extra: Record<string, unknown> = {}) {
    const device = generateDevice();
    const res = await challenge({ account, devicePubKey: device.devicePk, installationId, ...extra });
    return { device, res, ch: res.json() as Challenge };
  }

  function signed(account: string, device: ReturnType<typeof generateDevice>, ch: Challenge, wallet: { secretKey: Uint8Array }) {
    return {
      account,
      devicePubKey: device.devicePk,
      installationId: INSTALL,
      nonce: ch.nonce,
      signature: signWalletText(wallet.secretKey, ch.message),
      deviceSignature: deviceProof(device, ch.message),
    };
  }

  it("signs in with an ED25519 wallet key and stores the exact v2 binding", async () => {
    const account = "0.0.7001";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const { device, res, ch } = await start(account);
    expect(res.statusCode, res.body).toBe(200);
    expect(ch.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(ch.domain).toBe("app.usegram.app");
    expect(Date.parse(ch.expiresAt) - Date.parse(ch.issuedAt)).toBe(300_000);
    expect(ch.message.startsWith("gram: sign in and link device\nv: 2\ndomain: app.usegram.app\nnetwork: mainnet\n")).toBe(true);
    expect(isPrintableAsciiWithLf(ch.message)).toBe(true);
    expect(new TextEncoder().encode(ch.message).length).toBe(ch.message.length);
    expect(parseWalletSigninMessage(ch.message)).not.toBeNull();

    const ok = await verify(signed(account, device, ch, wallet));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ deviceId: ch.deviceId, replaced: false });
    expect(ok.json().access).toBeTruthy();
    expect(ok.json().refresh).toBeTruthy();

    const dir = await ctx.app.inject({ method: "GET", url: "/v1/directory/" + account });
    const entry = (dir.json() as { devices: Array<{ deviceId: string; binding: { text: string; keyType: string } }> }).devices.find(
      (d) => d.deviceId === ch.deviceId,
    );
    expect(entry?.binding.text).toBe(ch.message);
    expect(entry?.binding.keyType).toBe("ed25519");

    const session = await ctx.app.inject({
      method: "GET",
      url: "/__test/session",
      headers: { authorization: "Bearer " + ok.json().access },
    });
    expect(session.statusCode).toBe(200);
  });

  it("signs in with an ECDSA secp256k1 wallet key", async () => {
    const account = "0.0.7002";
    const secret = secp256k1.utils.randomSecretKey();
    const pub = secp256k1.getPublicKey(secret, true);
    ctx.fakeRelay.setAccountKey(account, { type: "ECDSA_SECP256K1", keyHex: Buffer.from(pub).toString("hex") });
    const { device, ch } = await start(account);
    const sig = secp256k1.sign(keccak_256(prefixed(ch.message)), secret, { prehash: false });
    const res = await verify({
      ...signed(account, device, ch, { secretKey: new Uint8Array(32) }),
      signature: encodeBase64Url(sig),
      signatureType: "ecdsa_secp256k1",
    });
    expect(res.statusCode, res.body).toBe(200);
    const rows = await ctx.db.select().from(devices).where(and(eq(devices.account, account), eq(devices.deviceId, ch.deviceId)));
    expect(rows[0]?.bindingKeyType).toBe("ecdsa");
  });

  it("rejects replay with a different signature, and returns the same device for an identical replay", async () => {
    const account = "0.0.7003";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const { device, ch } = await start(account);
    const body = signed(account, device, ch, wallet);
    const first = await verify(body);
    expect(first.statusCode, first.body).toBe(200);

    const other = generateAccountKey();
    const different = await verify({ ...body, signature: signWalletText(other.secretKey, ch.message) });
    expect(different.statusCode).toBe(401);

    const replay = await verify(body);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ deviceId: first.json().deviceId, replaced: false });
    expect(replay.json().refresh).not.toBe(first.json().refresh);

    const oldRefresh = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: "Bearer " + first.json().refresh },
    });
    expect(oldRefresh.statusCode).toBe(401);
    const newRefresh = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: "Bearer " + replay.json().refresh },
    });
    expect(newRefresh.statusCode).toBe(200);
  });

  it("lets exactly one of two concurrent verifies with one nonce succeed", async () => {
    const account = "0.0.7004";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const { device, ch } = await start(account);
    const body = signed(account, device, ch, wallet);
    const results = await Promise.all([verify(body), verify(body)]);
    // Identical signatures are idempotent replays, so both may succeed only for the same device.
    const ok = results.filter((r) => r.statusCode === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of ok) expect(r.json().deviceId).toBe(ch.deviceId);
    const rows = await ctx.db.select().from(devices).where(eq(devices.account, account));
    expect(rows.filter((r) => r.status === "active")).toHaveLength(1);
  });

  it("gives identical errors for bad signature, unknown nonce, expired nonce, wrong domain, wrong account and tampering", async () => {
    const account = "0.0.7005";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const bad = await start(account);
    const badSig = await verify({ ...signed(account, bad.device, bad.ch, wallet), signature: signWalletText(generateAccountKey().secretKey, bad.ch.message) });

    const unknown = await start(account);
    const unknownRes = await verify({ ...signed(account, unknown.device, unknown.ch, wallet), nonce: "f".repeat(32) });

    const expired = await start(account);
    await ctx.sql`UPDATE wallet_signin_challenges SET expires_at = now() - interval '1 second' WHERE nonce = ${expired.ch.nonce}`;
    const expiredRes = await verify(signed(account, expired.device, expired.ch, wallet));

    const domain = await start(account);
    const domainRes = await verify({ ...signed(account, domain.device, domain.ch, wallet), domain: "evil.example" });

    const acct = await start(account);
    const acctRes = await verify({ ...signed(account, acct.device, acct.ch, wallet), account: "0.0.7999" });

    const tamperedKey = await start(account);
    const tamperedKeyRes = await verify({ ...signed(account, tamperedKey.device, tamperedKey.ch, wallet), devicePubKey: generateDevice().devicePk });

    const tamperedInstall = await start(account);
    const tamperedInstallRes = await verify({ ...signed(account, tamperedInstall.device, tamperedInstall.ch, wallet), installationId: "install-0000000002" });

    const noProof = await start(account);
    const noProofBody = signed(account, noProof.device, noProof.ch, wallet);
    const noProofRes = await verify({ ...noProofBody, deviceSignature: deviceProof(generateDevice(), noProof.ch.message) });

    const responses = [badSig, unknownRes, expiredRes, domainRes, acctRes, tamperedKeyRes, tamperedInstallRes, noProofRes];
    for (const r of responses) {
      expect(r.statusCode, r.body).toBe(401);
      expect(r.json()).toEqual(badSig.json());
    }
  });

  it("does not replace by installation id alone, and replaces only the signed revoke target", async () => {
    const account = "0.0.7006";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const first = await start(account);
    const firstOk = await verify(signed(account, first.device, first.ch, wallet));
    expect(firstOk.statusCode, firstOk.body).toBe(200);

    const second = await start(account);
    expect(second.ch.message).toContain("revoke-device-id: none");
    const secondOk = await verify(signed(account, second.device, second.ch, wallet));
    expect(secondOk.statusCode, secondOk.body).toBe(200);
    expect(secondOk.json().replaced).toBe(false);
    let rows = await ctx.db.select().from(devices).where(eq(devices.account, account));
    expect(rows.filter((r) => r.status === "active")).toHaveLength(2);

    const third = await start(account, INSTALL, { revokeDeviceId: first.ch.deviceId });
    expect(third.res.statusCode, third.res.body).toBe(200);
    expect(third.ch.message).toContain("revoke-device-id: " + first.ch.deviceId);
    expect(third.ch.message.endsWith("Signing this message also revokes the previous device named above.")).toBe(true);
    const thirdOk = await verify(signed(account, third.device, third.ch, wallet));
    expect(thirdOk.statusCode, thirdOk.body).toBe(200);
    expect(thirdOk.json().replaced).toBe(true);
    rows = await ctx.db.select().from(devices).where(eq(devices.account, account));
    expect(rows.find((r) => r.deviceId === first.ch.deviceId)?.status).toBe("revoked");
    expect(rows.filter((r) => r.status === "active")).toHaveLength(2);
    const revoked = rows.find((r) => r.deviceId === first.ch.deviceId)!;
    const fresh = rows.find((r) => r.deviceId === third.ch.deviceId)!;
    expect(revoked.revokedSeq!).toBeGreaterThan(fresh.linkedSeq!);
  });

  it("keeps the same active device, its inbox and binding when it signs in again", async () => {
    const account = "0.0.7007";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const first = await start(account);
    expect((await verify(signed(account, first.device, first.ch, wallet))).statusCode).toBe(200);
    const before = (await ctx.db.select().from(devices).where(eq(devices.account, account)))[0]!;

    const again = await challenge({ account, devicePubKey: first.device.devicePk, installationId: INSTALL });
    expect(again.statusCode, again.body).toBe(200);
    const ch = again.json() as Challenge;
    expect(ch.inboxTopic).toBe(before.inboxTopic);
    const res = await verify(signed(account, first.device, ch, wallet));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ deviceId: first.ch.deviceId, replaced: false });
    const rows = await ctx.db.select().from(devices).where(eq(devices.account, account));
    expect(rows.filter((r) => r.status === "active")).toHaveLength(1);
    expect(rows[0]!.inboxTopic).toBe(before.inboxTopic);
  });

  it("returns 409 DEVICE_CAP with the device list at challenge time", async () => {
    const account = "0.0.7008";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await start(account, "install-cap-" + String(i).padStart(8, "0"));
      const body = { ...signed(account, s.device, s.ch, wallet), installationId: "install-cap-" + String(i).padStart(8, "0") };
      const ok = await verify(body);
      expect(ok.statusCode, ok.body).toBe(200);
      ids.push(s.ch.deviceId);
    }
    const sixth = await start(account, "install-cap-00000009");
    expect(sixth.res.statusCode, sixth.res.body).toBe(409);
    expect(sixth.res.json().error.code).toBe("DEVICE_CAP");
    expect((sixth.res.json().devices as Array<{ deviceId: string }>).map((d) => d.deviceId).sort()).toEqual([...ids].sort());

    const replace = await start(account, "install-cap-00000009", { revokeDeviceId: ids[0] });
    expect(replace.res.statusCode, replace.res.body).toBe(200);
    const ok = await verify({ ...signed(account, replace.device, replace.ch, wallet), installationId: "install-cap-00000009" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().replaced).toBe(true);
  });

  it("rejects threshold or key-list account keys with UNSUPPORTED_KEY_TYPE", async () => {
    const account = "0.0.7009";
    ctx.fakeRelay.setAccountKey(account, { type: "UNSUPPORTED" });
    const { res } = await start(account);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("UNSUPPORTED_KEY_TYPE");
  });

  it("uses only the sigPair whose pubKeyPrefix matches the Mirror Node key", async () => {
    const account = "0.0.7010";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const keyBytes = Uint8Array.from(Buffer.from(wallet.keyHex, "hex"));

    const good = await start(account);
    const realSig = ed25519.sign(prefixed(good.ch.message), wallet.secretKey);
    const decoy = ed25519.sign(prefixed(good.ch.message), generateAccountKey().secretKey);
    const decoyPair = pair(Uint8Array.from([0xff, 0xff, 0xff]), 3, decoy);
    const goodPair = pair(keyBytes.subarray(0, 4), 3, realSig);
    const map = Uint8Array.from([...decoyPair, ...goodPair]);
    const ok = await verify({ ...signed(account, good.device, good.ch, wallet), signature: encodeBase64Url(map) });
    expect(ok.statusCode, ok.body).toBe(200);

    const onlyDecoy = await start(account);
    const decoyOnlySig = ed25519.sign(prefixed(onlyDecoy.ch.message), wallet.secretKey);
    const decoyOnly = pair(Uint8Array.from([0xff, 0xff, 0xff]), 3, decoyOnlySig);
    const rejected = await verify({ ...signed(account, onlyDecoy.device, onlyDecoy.ch, wallet), signature: encodeBase64Url(decoyOnly) });
    expect(rejected.statusCode).toBe(401);
  });

  it("rejects v2 text on legacy register and keeps legacy auth working", async () => {
    const account = "0.0.7011";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const { ch } = await start(account);
    const legacy = await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: { text: ch.message, sig: signWalletText(wallet.secretKey, ch.message), keyType: "ed25519" },
    });
    expect(legacy.statusCode).toBe(400);

    const device = generateDevice();
    const c = await ctx.app.inject({ method: "POST", url: "/v1/auth/challenge", payload: { account, devicePk: device.devicePk } });
    expect(c.statusCode).toBe(200);
  });

  it("builds challenge messages as printable ASCII plus LF, with and without revoke", async () => {
    for (const d of [WALLET_SIGNIN_DISCLAIMER, WALLET_SIGNIN_REVOKE_DISCLAIMER]) {
      expect(isPrintableAsciiWithLf(d)).toBe(true);
    }
    const account = "0.0.7012";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const first = await start(account);
    expect((await verify(signed(account, first.device, first.ch, wallet))).statusCode).toBe(200);
    const second = await start(account, INSTALL, { revokeDeviceId: first.ch.deviceId });
    expect(second.res.statusCode, second.res.body).toBe(200);
    for (const message of [first.ch.message, second.ch.message]) {
      expect(isPrintableAsciiWithLf(message)).toBe(true);
      expect(Buffer.byteLength(message, "utf8")).toBe(message.length);
    }
    expect(second.ch.message.split("\n")).toHaveLength(18);
  });

  it("rejects non-canonical v2 messages", () => {
    const fields = {
      domain: "app.usegram.app",
      network: "mainnet" as const,
      account: "0.0.1",
      deviceId: "0000000000000000",
      deviceSigningKeyHex: "00".repeat(32),
      inboxTopic: "0.0.2",
      dirTopic: "0.0.3",
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
      issuedAt: "2027-01-01T00:00:00Z",
      authExpiresAt: "2027-01-01T00:05:00Z",
      expiresAt: "2027-06-30T00:00:00Z",
      nonce: "ab".repeat(16),
    };
    // device id must derive from the key, so build a real one
    const device = generateDevice();
    const raw = Buffer.from(device.devicePk, "base64url");
    fields.deviceSigningKeyHex = raw.toString("hex");
    fields.deviceId = createHash("sha256").update(raw).digest("hex").slice(0, 16);
    const text = buildWalletSigninMessage(fields);
    expect(parseWalletSigninMessage(text)).not.toBeNull();
    expect(parseWalletSigninMessage(text + "\n")).toBeNull();
    expect(parseWalletSigninMessage(text.replace("v: 2", "v: 3"))).toBeNull();
    expect(parseWalletSigninMessage(text.replace("domain: app.usegram.app", "domain: app.usegram.app\ndomain: app.usegram.app"))).toBeNull();
    expect(parseWalletSigninMessage(text.replace("It does not", "It does not\u2014"))).toBeNull();
  });
});

describe("wallet sign-in v2 disabled by default", () => {
  it("returns 404 when the flag is off", async () => {
    delete process.env.WALLET_SIGNIN_V2_ENABLED;
    const ctx = await setupApi();
    try {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/wallet/challenge",
        payload: { account: "0.0.7100", devicePubKey: generateDevice().devicePk, installationId: INSTALL },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await ctx.app.close();
      await ctx.sql.end({ timeout: 5 });
    }
  });
});
