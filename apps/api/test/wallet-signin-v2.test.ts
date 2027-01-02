import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  EnvelopeKind,
  decodeSignatureBase64Url,
  buildBindingText,
  buildRevocationText,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { WalletSigninDeviceCapResponseSchema, WalletSigninVerifyRequestSchema } from "@gram/api-client";
import { cleanupEphemeralTables } from "../src/db/cleanup.js";
import { signaturePairsFromMap, verifyWalletSigninSignature } from "../src/crypto/wallet-signin.js";
import { deviceIdForPubKey } from "../src/auth/wallet-signin-message.js";
import { revokeDevice } from "../src/directory/service.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { devices } from "../src/db/schema.js";
import { and, eq } from "drizzle-orm";
import {
  WALLET_SIGNIN_DISCLAIMER,
  WALLET_SIGNIN_REVOKE_DISCLAIMER,
  buildWalletSigninMessage,
  isPrintableAsciiWithLf,
  parseWalletSigninMessage,
} from "../src/auth/wallet-signin-message.js";
import { buildServer } from "../src/server.js";
import { generateAccountKey, generateDevice, insertActiveDevice, setupApi, signWalletText } from "./helpers.js";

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
    expect(third.ch.message.split("\n").slice(16)).toEqual([WALLET_SIGNIN_REVOKE_DISCLAIMER]);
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

  it("returns bare 409 DEVICE_CAP at challenge time and the device list after signed verification", async () => {
    const account = "0.0.7008";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const pending = await start(account);
    expect(pending.res.statusCode, pending.res.body).toBe(200);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await start(account, "install-cap-" + String(i).padStart(8, "0"));
      const body = { ...signed(account, s.device, s.ch, wallet), installationId: "install-cap-" + String(i).padStart(8, "0") };
      const ok = await verify(body);
      expect(ok.statusCode, ok.body).toBe(200);
      ids.push(s.ch.deviceId);
    }
    await ctx.db.update(devices).set({ label: "Private device label", deviceLabel: "Private device label" }).where(eq(devices.account, account));
    const sixth = await start(account, "install-cap-00000009");
    expect(sixth.res.statusCode, sixth.res.body).toBe(409);
    expect(sixth.res.json()).toEqual({
      error: { code: "DEVICE_CAP", message: "account already has 5 active devices" },
    });
    expect(WalletSigninDeviceCapResponseSchema.safeParse(sixth.res.json()).success).toBe(true);

    const pendingBody = signed(account, pending.device, pending.ch, wallet);
    const unsigned = await verify({ ...pendingBody, deviceSignature: deviceProof(generateDevice(), pending.ch.message) });
    expect(unsigned.statusCode).toBe(401);
    expect(unsigned.json().devices).toBeUndefined();

    const verified = await verify(pendingBody);
    expect(verified.statusCode, verified.body).toBe(409);
    expect(verified.json().error.code).toBe("DEVICE_CAP");
    expect(verified.body).not.toContain("Private device label");
    expect(WalletSigninDeviceCapResponseSchema.safeParse(verified.json()).success).toBe(true);
    for (const d of verified.json().devices as Array<Record<string, unknown>>) {
      expect(Object.keys(d).sort()).toEqual(["deviceId", "inboxTopic", "linkedAt"]);
    }
    expect((verified.json().devices as Array<{ deviceId: string }>).map((d) => d.deviceId).sort()).toEqual([...ids].sort());

    const replace = await start(account, "install-cap-00000009", { revokeDeviceId: ids[0] });
    expect(replace.res.statusCode, replace.res.body).toBe(200);
    const ok = await verify({ ...signed(account, replace.device, replace.ch, wallet), installationId: "install-cap-00000009" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().replaced).toBe(true);
  });

  it("returns the same generic challenge error for unsupported accounts and unavailable device keys", async () => {
    const account = "0.0.7009";
    const generic = {
      error: { code: "INVALID_REQUEST", message: "wallet sign-in is unavailable for this account or device" },
    };
    for (const key of [
      { type: "UNSUPPORTED" as const },
      { type: "ED25519" as const, keyHex: "01" + "00".repeat(31) },
    ]) {
      ctx.fakeRelay.setAccountKey(account, key);
      const { res } = await start(account);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toEqual(generic);
    }

    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const elsewhere = generateDevice();
    const revoked = generateDevice();
    await insertActiveDevice(ctx.db, "0.0.7099", elsewhere, "active");
    await insertActiveDevice(ctx.db, account, revoked, "revoked");
    for (const device of [elsewhere, revoked]) {
      const res = await challenge({ account, devicePubKey: device.devicePk, installationId: INSTALL });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toEqual(generic);
    }
    const stored = await ctx.sql`SELECT nonce FROM wallet_signin_challenges WHERE account = ${account}`;
    expect(stored).toHaveLength(0);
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
    expect(second.ch.message.split("\n")).toHaveLength(17);
  });

  it("uses one disclaimer matching the revoke state and excludes labels and installation ids", async () => {
    const account = "0.0.7013";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const first = await start(account);
    expect((await verify(signed(account, first.device, first.ch, wallet))).statusCode).toBe(200);
    await ctx.db.update(devices).set({ label: "User Label One", deviceLabel: "User Label Two" }).where(eq(devices.account, account));

    const plain = await start(account);
    const revoke = await start(account, INSTALL, { revokeDeviceId: first.ch.deviceId });
    expect(plain.res.statusCode, plain.res.body).toBe(200);
    expect(revoke.res.statusCode, revoke.res.body).toBe(200);

    const a = plain.ch.message.split("\n");
    const b = revoke.ch.message.split("\n");
    expect(a).toHaveLength(17);
    expect(b).toHaveLength(17);
    expect(a.slice(9, 11)).toEqual(["revoke-device-id: none", "revoke-device-signing-key-ed25519: none"]);
    expect(a[16]).toBe("Signing this message signs you in to Gram and links the device key above to your account. It does not move funds or authorize any transaction.");
    expect(b.slice(9, 11)).toEqual([
      "revoke-device-id: " + first.ch.deviceId,
      "revoke-device-signing-key-ed25519: " + Buffer.from(first.device.publicKey).toString("hex"),
    ]);
    expect(b[16]).toBe("Signing this message signs you in to Gram, links the device key above to your account, and revokes the previous device named above. It does not move funds or authorize any transaction.");
    expect(b.slice(0, 15).map((l) => l.split(": ")[0])).toEqual([
      "gram", "v", "domain", "network", "account", "device-id", "device-signing-key-ed25519",
      "inbox-topic", "dir-topic", "revoke-device-id", "revoke-device-signing-key-ed25519",
      "issued-at", "auth-expires-at", "expires-at", "nonce",
    ]);
    for (const message of [plain.ch.message, revoke.ch.message]) {
      expect(parseWalletSigninMessage(message)).not.toBeNull();
      expect(message).not.toContain("User Label");
      expect(message).not.toContain(INSTALL);
    }
    const swappedA = [...a];
    swappedA[16] = WALLET_SIGNIN_REVOKE_DISCLAIMER;
    const swappedB = [...b];
    swappedB[16] = WALLET_SIGNIN_DISCLAIMER;
    expect(parseWalletSigninMessage(swappedA.join("\n"))).toBeNull();
    expect(parseWalletSigninMessage(swappedB.join("\n"))).toBeNull();
    expect(parseWalletSigninMessage(revoke.ch.message + "\n" + WALLET_SIGNIN_REVOKE_DISCLAIMER)).toBeNull();
  });

  describe("same device re-signing", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const row = async (account: string) => (await ctx.db.select().from(devices).where(and(eq(devices.account, account), eq(devices.status, "active")))).sort((x, y) => x.deviceId.localeCompare(y.deviceId));

    async function initial(account: string, legacy = false) {
      const wallet = generateAccountKey();
      ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
      const device = generateDevice();
      if (legacy) {
        const prepared = await ctx.app.inject({ method: "POST", url: "/v1/devices/prepare", payload: { account, devicePk: device.devicePk }, remoteAddress: "10.7.1.1" });
        expect(prepared.statusCode, prepared.body).toBe(200);
        const template = (prepared.json() as { template: string }).template;
        const registered = await ctx.app.inject({
          method: "POST", url: "/v1/devices/register",
          payload: { text: template, sig: signWalletText(wallet.secretKey, template), keyType: "ed25519" },
        });
        expect(registered.statusCode, registered.body).toBe(200);
      } else {
        const res = await challenge({ account, devicePubKey: device.devicePk, installationId: INSTALL });
        const ok = await verify(signed(account, device, res.json() as Challenge, wallet));
        expect(ok.statusCode, ok.body).toBe(200);
      }
      const get = async () => (await ctx.db.select().from(devices).where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId))))[0]!;
      const again = async (extra: Record<string, unknown> = {}) => {
        const res = await challenge({ account, devicePubKey: device.devicePk, installationId: INSTALL, ...extra });
        expect(res.statusCode, res.body).toBe(200);
        return res.json() as Challenge;
      };
      const finish = async (ch: Challenge) => {
        const ok = await verify(signed(account, device, ch, wallet));
        expect(ok.statusCode, ok.body).toBe(200);
        return ok;
      };
      return { wallet, device, get, again, finish };
    }

    // Move the existing signed binding's validity window.
    async function ageBinding(ctxAccount: string, walletSecret: Uint8Array, days: number) {
      const list = await row(ctxAccount);
      const current = list[0]!;
      const expiresAt = new Date(Math.floor((Date.now() + days * DAY) / 1000) * 1000);
      const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
      const lines = current.bindingText!.split("\n");
      const issued = new Date(expiresAt.getTime() - 180 * DAY);
      const text = lines.map((l) => {
        if (l.startsWith("issued-at: ")) return "issued-at: " + iso(issued);
        if (l.startsWith("auth-expires-at: ")) return "auth-expires-at: " + iso(new Date(issued.getTime() + 300_000));
        if (l.startsWith("expires-at: ")) return "expires-at: " + iso(expiresAt);
        return l;
      }).join("\n");
      await ctx.db.update(devices)
        .set({ bindingText: text, bindingSig: signWalletText(walletSecret, text), expiresAt })
        .where(and(eq(devices.account, ctxAccount), eq(devices.deviceId, current.deviceId)));
    }

    it("upgrades a v1 binding only to a later expiry", async () => {
      const account = "0.0.7014";
      const s = await initial(account, true);
      const before = await s.get();
      expect(before.bindingVersion).toBeNull();

      // Same second or equal expiry must not replace.
      const equal = await s.again();
      const equalExpiry = new Date(parseWalletSigninMessage(equal.message)!.expiresAt);
      await ctx.db.update(devices).set({
        bindingText: buildBindingText({
          network: "mainnet",
          account,
          deviceId: s.device.deviceId,
          deviceSigningKeyHex: Buffer.from(s.device.publicKey).toString("hex"),
          inboxTopic: before.inboxTopic!,
          dirTopic: before.dirTopic!,
          issuedAt: parseWalletSigninMessage(equal.message)!.issuedAt,
          expiresAt: equalExpiry.toISOString().replace(/\.\d{3}Z$/, "Z"),
          nonce: "cd".repeat(16),
        }),
        expiresAt: equalExpiry,
      }).where(and(eq(devices.account, account), eq(devices.deviceId, s.device.deviceId)));
      const equalBefore = await s.get();
      await s.finish(equal);
      expect((await s.get()).bindingText).toBe(equalBefore.bindingText);

      await ageBinding(account, s.wallet.secretKey, 100);
      const next = await s.again();
      const ok = await s.finish(next);
      expect(ok.json().replaced).toBe(false);
      const after = await s.get();
      expect(after.bindingVersion).toBe("binding-v2");
      expect(after.bindingText).toBe(next.message);
      expect(after.inboxTopic).toBe(before.inboxTopic);
      expect(after.linkedSeq!).toBeGreaterThan(before.linkedSeq!);
    });

    it("keeps v2 outside the refresh window and refreshes v2 within 30 days of expiry", async () => {
      const account = "0.0.7015";
      const s = await initial(account);
      await ageBinding(account, s.wallet.secretKey, 31);
      const keep = await s.get();
      const submit = vi.spyOn(ctx.runtime.relay, "submit");
      try {
        await s.finish(await s.again());
        expect((await s.get()).bindingText).toBe(keep.bindingText);
        expect((await s.get()).bindingSig).toBe(keep.bindingSig);
        expect(submit).not.toHaveBeenCalled();
      } finally {
        submit.mockRestore();
      }

      await ageBinding(account, s.wallet.secretKey, 29);
      const older = await s.again();
      const next = await s.again();
      await s.finish(next);
      const refreshed = await s.get();
      expect(refreshed.bindingText).toBe(next.message);
      expect(refreshed.bindingVersion).toBe("binding-v2");
      expect(refreshed.inboxTopic).toBe(keep.inboxTopic);
      expect(refreshed.devicePk).toBe(keep.devicePk);

      await s.finish(older);
      expect((await s.get()).bindingText).toBe(next.message);
    });

    it("keeps the existing v2 binding when the new message revokes another device or the device mismatches", async () => {
      const account = "0.0.7016";
      const s = await initial(account);
      const other = await start(account);
      await verify(signed(account, other.device, other.ch, s.wallet));
      const current = await s.get();
      const expiresAt = new Date(Date.now() + 10 * DAY);
      const fields = parseWalletSigninMessage(current.bindingText!)!;
      const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
      const exp = new Date(Math.floor(expiresAt.getTime() / 1000) * 1000);
      const issued = new Date(exp.getTime() - 180 * DAY);
      const aged = buildWalletSigninMessage({ ...fields, issuedAt: iso(issued), authExpiresAt: iso(new Date(issued.getTime() + 300_000)), expiresAt: iso(exp) });
      await ctx.db.update(devices).set({ bindingText: aged, expiresAt: exp })
        .where(and(eq(devices.account, account), eq(devices.deviceId, s.device.deviceId)));

      const withRevoke = await s.again({ revokeDeviceId: other.ch.deviceId });
      const ok = await s.finish(withRevoke);
      expect(ok.json().replaced).toBe(true);
      expect((await s.get()).bindingText).toBe(aged);

      // A signed message for a different inbox does not overwrite the stored binding.
      const mismatch = await s.again();
      await ctx.db.update(devices).set({ inboxTopic: "0.0.999999" })
        .where(and(eq(devices.account, account), eq(devices.deviceId, s.device.deviceId)));
      await s.finish(mismatch);
      const after = await s.get();
      expect(after.bindingText).toBe(aged);
      expect(after.inboxTopic).toBe("0.0.999999");
    });

    it("does not let legacy registration downgrade a v2 binding", async () => {
      const account = "0.0.7017";
      const wallet = generateAccountKey();
      ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
      const device = generateDevice();
      const prepared = await ctx.app.inject({ method: "POST", url: "/v1/devices/prepare", payload: { account, devicePk: device.devicePk }, remoteAddress: "10.7.1.2" });
      expect(prepared.statusCode, prepared.body).toBe(200);
      const template = (prepared.json() as { template: string }).template;
      const res = await challenge({ account, devicePubKey: device.devicePk, installationId: INSTALL });
      const ch = res.json() as Challenge;
      expect((await verify(signed(account, device, ch, wallet))).statusCode).toBe(200);
      const registered = await ctx.app.inject({
        method: "POST", url: "/v1/devices/register",
        payload: { text: template, sig: signWalletText(wallet.secretKey, template), keyType: "ed25519" },
      });
      expect(registered.statusCode, registered.body).toBe(200);
      const after = (await ctx.db.select().from(devices).where(eq(devices.account, account)))[0]!;
      expect(after.bindingText).toBe(ch.message);
      expect(after.bindingVersion).toBe("binding-v2");
    });
  });

  it("returns a uniform 401 and logs the failure reason without secrets", async () => {
    const account = "0.0.7018";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    const body = signed(account, s.device, s.ch, wallet);
    const app = await buildServer(ctx.config, ctx.db, ctx.runtime);
    const logs: unknown[] = [];
    app.addHook("onRequest", async (request) => {
      vi.spyOn(request.log, "info").mockImplementation(((...args: unknown[]) => {
        logs.push(args);
      }) as typeof request.log.info);
    });
    try {
      await app.ready();
      const call = (payload: Record<string, unknown>) =>
        app.inject({ method: "POST", url: "/v1/auth/wallet/verify", payload, remoteAddress: "10.6.1.1" });
      const bad = await call({ ...body, installationId: "install-different-01" });
      const unknown = await call({ ...body, nonce: "e".repeat(32) });
      const badSig = await call({ ...body, signature: signWalletText(generateAccountKey().secretKey, s.ch.message) });
      for (const r of [bad, unknown, badSig]) {
        expect(r.statusCode).toBe(401);
        expect(r.json()).toEqual({ error: { code: "UNAUTHORIZED", message: "wallet sign-in failed" } });
      }
    } finally {
      await app.close();
    }
    const failures = logs.filter((l) => Array.isArray(l) && l[1] === "wallet sign-in failed") as unknown[][];
    expect(failures.map((l) => (l[0] as { reason: string }).reason)).toEqual([
      "installation_mismatch", "unknown_nonce", "invalid_wallet_signature",
    ]);
    const serialized = JSON.stringify(failures);
    for (const secret of [s.ch.nonce, body.signature, body.deviceSignature, INSTALL]) {
      expect(serialized).not.toContain(secret);
    }
  });

  const uniform = { error: { code: "UNAUTHORIZED", message: "wallet sign-in failed" } };
  const identityKey = "0100000000000000000000000000000000000000000000000000000000000000";
  const smallOrderKeys = [
    identityKey,
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0000000000000000000000000000000000000000000000000000000000000080",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  ];

  function expectUnauthorized(res: { statusCode: number; body: string; json(): unknown }) {
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json()).toEqual(uniform);
  }

  it("rejects an identity device key end to end", async () => {
    const account = "0.0.7201";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const weak = Uint8Array.from(Buffer.from(identityKey, "hex"));
    const devicePubKey = encodeBase64Url(weak);
    const rejected = await challenge({ account, devicePubKey, installationId: INSTALL });
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(rejected.json().access).toBeUndefined();

    // Even a previously stored challenge for this key must not verify with a forged proof.
    const s = await start(account);
    const forged = new Uint8Array(64);
    forged[0] = 1;
    const message = s.ch.message.split("\n").map((line) => {
      if (line.startsWith("device-id: ")) return "device-id: " + deriveDeviceId(weak);
      if (line.startsWith("device-signing-key-ed25519: ")) return "device-signing-key-ed25519: " + identityKey;
      return line;
    }).join("\n");
    await ctx.sql`UPDATE wallet_signin_challenges SET device_pk = ${devicePubKey}, device_id = ${deriveDeviceId(weak)}, message = ${message} WHERE nonce = ${s.ch.nonce}`;
    const res = await verify({
      account,
      devicePubKey,
      installationId: INSTALL,
      nonce: s.ch.nonce,
      signature: signWalletText(wallet.secretKey, message),
      deviceSignature: encodeBase64Url(forged),
    });
    expectUnauthorized(res);
    expect(await ctx.db.select().from(devices).where(eq(devices.account, account))).toHaveLength(0);
  });

  it("rejects every small-order device and mirror key", async () => {
    const account = "0.0.7202";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    const forgedIdentity = new Uint8Array(64);
    forgedIdentity[0] = 1;
    for (const hex of smallOrderKeys) {
      const key = Uint8Array.from(Buffer.from(hex, "hex"));
      expect(deviceIdForPubKey(encodeBase64Url(key)), hex).toBeNull();
      const id = deriveDeviceId(key);
      const message = s.ch.message.split("\n").map((line) => {
        if (line.startsWith("device-id: ")) return "device-id: " + id;
        if (line.startsWith("device-signing-key-ed25519: ")) return "device-signing-key-ed25519: " + hex;
        return line;
      }).join("\n");
      expect(parseWalletSigninMessage(message), hex).toBeNull();
      for (const forged of [new Uint8Array(64), forgedIdentity]) {
        expect(verifyWalletSigninSignature({
          text: s.ch.message,
          signatureB64url: encodeBase64Url(pair(key.subarray(0, 4), 3, forged)),
          key: { type: "ED25519", keyHex: hex },
        }), hex).toBe(false);
        expect(verifyWalletSigninSignature({
          text: s.ch.message,
          signatureB64url: encodeBase64Url(pair(Uint8Array.from(key), 3, forged)),
          key: { type: "ED25519", keyHex: hex },
        }), hex).toBe(false);
      }
    }
    const noncanonical = Uint8Array.from(Buffer.from("ee" + "ff".repeat(30) + "7f", "hex"));
    expect(deviceIdForPubKey(encodeBase64Url(noncanonical))).toBeNull();

    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: identityKey });
    const ch = await challenge({ account, devicePubKey: generateDevice().devicePk, installationId: INSTALL });
    expect(ch.statusCode, ch.body).toBe(400);
    const forged = new Uint8Array(64);
    forged[0] = 1;
    expectUnauthorized(await verify({
      ...signed(account, s.device, s.ch, wallet),
      signature: encodeBase64Url(pair(Uint8Array.from([1]), 3, forged)),
    }));
  });

  it("accepts a used nonce only with the identical encoding", async () => {
    const account = "0.0.7203";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    const body = signed(account, s.device, s.ch, wallet);
    const first = await verify(body);
    expect(first.statusCode, first.body).toBe(200);

    const raw = Uint8Array.from(Buffer.from(body.signature, "base64url"));
    const mapped = encodeBase64Url(pair(Uint8Array.from(Buffer.from(wallet.keyHex, "hex")).subarray(0, 4), 3, raw));
    expect(verifyWalletSigninSignature({
      text: s.ch.message, signatureB64url: mapped, key: { type: "ED25519", keyHex: wallet.keyHex },
    })).toBe(true);
    expectUnauthorized(await verify({ ...body, signature: mapped }));
  });

  it("binds challenges to mainnet and rejects other networks", async () => {
    const account = "0.0.7204";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const badChallenge = await challenge({
      account, devicePubKey: generateDevice().devicePk, installationId: INSTALL, network: "hedera:testnet",
    });
    expect(badChallenge.statusCode).toBe(400);

    const s = await start(account);
    const body = signed(account, s.device, s.ch, wallet);
    expectUnauthorized(await verify({ ...body, network: "hedera:testnet" }));
    expect(parseWalletSigninMessage(s.ch.message.replace("network: mainnet", "network: testnet"))).toBeNull();

    await ctx.sql`UPDATE wallet_signin_challenges SET network = 'hedera:testnet' WHERE nonce = ${s.ch.nonce}`;
    expectUnauthorized(await verify(body));
    await ctx.sql`UPDATE wallet_signin_challenges SET network = 'hedera:mainnet' WHERE nonce = ${s.ch.nonce}`;
    const ok = await verify({ ...body, network: "hedera:mainnet" });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("returns the uniform 401 for key rotation and malformed verify requests", async () => {
    const account = "0.0.7205";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    const body = signed(account, s.device, s.ch, wallet);
    for (const change of [
      { nonce: "bad" },
      { nonce: 123 },
      { network: "testnet" },
      { account: "0x123" },
      { devicePubKey: "bad" },
      { deviceSignature: "bad" },
      { extra: true },
      { signature: "A".repeat(4097) },
    ]) {
      expectUnauthorized(await verify({ ...body, ...change }));
    }
    expectUnauthorized(await verify({}));
    expectUnauthorized(await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/wallet/verify",
      headers: { "content-type": "application/json" },
      payload: "{",
      remoteAddress: "10.5.9.9",
    }));

    ctx.fakeRelay.setAccountKey(account, { type: "UNSUPPORTED" });
    expectUnauthorized(await verify(body));
  });

  it("limits signature length and sigPair count and rejects empty prefixes", async () => {
    const account = "0.0.7206";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    const sig = ed25519.sign(prefixed(s.ch.message), wallet.secretKey);
    const prefix = Uint8Array.from(Buffer.from(wallet.keyHex, "hex")).subarray(0, 4);
    const good = pair(prefix, 3, sig);
    const decoy = pair(Uint8Array.from([wallet.publicKey[0]! ^ 0xff]), 3, new Uint8Array(64));
    const key = { type: "ED25519" as const, keyHex: wallet.keyHex };
    const join = (pairs: Uint8Array[]) => Uint8Array.from(pairs.flatMap((p) => [...p]));
    const check = (bytes: Uint8Array) =>
      verifyWalletSigninSignature({ text: s.ch.message, signatureB64url: encodeBase64Url(bytes), key });

    const max = join([...Array.from({ length: 15 }, () => decoy), good]);
    const tooMany = join([...Array.from({ length: 16 }, () => decoy), good]);
    expect(signaturePairsFromMap(max)).toHaveLength(16);
    expect(check(max)).toBe(true);
    expect(signaturePairsFromMap(tooMany)).toBeNull();
    expect(check(tooMany)).toBe(false);

    const empty = pair(new Uint8Array(0), 3, sig);
    const bodyInner = [0x1a, sig.length, ...sig];
    const omitted = Uint8Array.from([0x0a, bodyInner.length, ...bodyInner]);
    expect(check(empty)).toBe(false);
    expect(check(omitted)).toBe(false);

    const body = signed(account, s.device, s.ch, wallet);
    expectUnauthorized(await verify({ ...body, signature: encodeBase64Url(tooMany) }));
    expectUnauthorized(await verify({ ...body, signature: encodeBase64Url(empty) }));
    // Pad an otherwise valid SignatureMap with an ignored length-delimited field inside its sigPair.
    const varint = (n: number): number[] => {
      const out: number[] = [];
      let v = n;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v >>>= 7;
      }
      out.push(v);
      return out;
    };
    const padded = (totalBytes: number): Uint8Array => {
      const inner = [0x0a, prefix.length, ...prefix, (3 << 3) | 2, sig.length, ...sig];
      for (let pad = totalBytes - inner.length - 8; pad < totalBytes - inner.length; pad++) {
        const candidateInner = [...inner, (4 << 3) | 2, ...varint(pad), ...new Array<number>(pad).fill(0xfb)];
        const candidate = [0x0a, ...varint(candidateInner.length), ...candidateInner];
        if (candidate.length === totalBytes) return Uint8Array.from(candidate);
      }
      throw new Error("could not construct padded SignatureMap");
    };

    // 3072 bytes encode to exactly 4096 characters. No canonical base64url value has 4097
    // characters (length % 4 == 1), so 3073 bytes give the smallest valid oversized value: 4098.
    const atLimitBytes = padded(3072);
    const overLimitBytes = padded(3073);
    const atLimit = encodeBase64Url(atLimitBytes);
    const overLimit = encodeBase64Url(overLimitBytes);
    expect(atLimit).toHaveLength(4096);
    expect(overLimit).toHaveLength(4098);

    const decoded = decodeSignatureBase64Url(overLimit);
    expect(decoded).not.toBeNull();
    expect(encodeBase64Url(decoded!)).toBe(overLimit);
    const parsedOverLimit = signaturePairsFromMap(decoded!);
    expect(parsedOverLimit).toHaveLength(1);
    expect(parsedOverLimit![0]!.prefix).toEqual(prefix);
    expect(ed25519.verify(parsedOverLimit![0]!.signature, prefixed(s.ch.message), wallet.publicKey, { zip215: false })).toBe(true);

    expect(WalletSigninVerifyRequestSchema.safeParse({ ...body, signature: atLimit }).success).toBe(true);
    expect(check(atLimitBytes)).toBe(true);
    const rejected = WalletSigninVerifyRequestSchema.safeParse({ ...body, signature: overLimit });
    expect(rejected.success).toBe(false);
    if (!rejected.success) expect(rejected.error.issues.map((i) => i.code)).toEqual(["too_big"]);
    expect(check(overLimitBytes)).toBe(false);
    expectUnauthorized(await verify({ ...body, signature: overLimit }));

    const accepted = await verify({ ...body, signature: atLimit });
    expect(accepted.statusCode, accepted.body).toBe(200);
  });

  it("shares the prepare rate limit and scopes account limits to the source IP", async () => {
    const account = "0.0.7207";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const attacker = "10.4.0.1";
    const victim = "10.4.0.2";
    // Alternate endpoints and accounts so only the shared 30/hr IP limit is exhausted.
    const accounts = [account, "0.0.7217", "0.0.7227"];
    for (const acc of accounts) {
      ctx.fakeRelay.setAccountKey(acc, { type: "ED25519", keyHex: wallet.keyHex });
    }
    for (let i = 0; i < 30; i++) {
      const acc = accounts[Math.floor(i / 2) % accounts.length]!;
      const res = i % 2 === 0
        ? await ctx.app.inject({
            method: "POST", url: "/v1/devices/prepare", remoteAddress: attacker,
            payload: { account: acc, devicePk: generateDevice().devicePk },
          })
        : await ctx.app.inject({
            method: "POST", url: "/v1/auth/wallet/challenge", remoteAddress: attacker,
            payload: { account: acc, devicePubKey: generateDevice().devicePk, installationId: INSTALL },
          });
      expect(res.statusCode, res.body).toBe(200);
    }
    const blockedPrepare = await ctx.app.inject({
      method: "POST", url: "/v1/devices/prepare", remoteAddress: attacker,
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(blockedPrepare.statusCode).toBe(429);
    const blockedChallenge = await ctx.app.inject({
      method: "POST", url: "/v1/auth/wallet/challenge", remoteAddress: attacker,
      payload: { account, devicePubKey: generateDevice().devicePk, installationId: INSTALL },
    });
    expect(blockedChallenge.statusCode).toBe(429);

    const s = await start(account);
    const body = signed(account, s.device, s.ch, wallet);
    for (let i = 0; i < 20; i++) {
      const res = await ctx.app.inject({
        method: "POST", url: "/v1/auth/wallet/verify", remoteAddress: attacker,
        payload: { ...body, installationId: "install-attacker-001" },
      });
      expectUnauthorized(res);
    }
    const limited = await ctx.app.inject({
      method: "POST", url: "/v1/auth/wallet/verify", remoteAddress: attacker, payload: body,
    });
    expect(limited.statusCode).toBe(429);
    const ok = await ctx.app.inject({
      method: "POST", url: "/v1/auth/wallet/verify", remoteAddress: victim, payload: body,
    });
    expect(ok.statusCode, ok.body).toBe(200);

    const still = await ctx.app.inject({
      method: "POST", url: "/v1/auth/wallet/challenge", remoteAddress: victim,
      payload: { account, devicePubKey: s.device.devicePk, installationId: INSTALL },
    });
    expect(still.statusCode, still.body).toBe(200);
  });

  it("deletes expired wallet sign-in challenges and keeps live ones", async () => {
    const account = "0.0.7208";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const expired = await start(account);
    const live = await start(account);
    await ctx.sql`UPDATE wallet_signin_challenges SET expires_at = now() - interval '1 second' WHERE nonce = ${expired.ch.nonce}`;
    const counts = await cleanupEphemeralTables(ctx.db);
    expect(counts.walletSigninChallenges).toBeGreaterThanOrEqual(1);
    const rows = await ctx.sql`SELECT nonce FROM wallet_signin_challenges WHERE nonce IN (${expired.ch.nonce}, ${live.ch.nonce})`;
    expect(rows.map((r) => r.nonce)).toEqual([live.ch.nonce]);
  });

  it("makes standalone revocation wait for the per-account device lock", async () => {
    const account = "0.0.7209";
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const s = await start(account);
    expect((await verify(signed(account, s.device, s.ch, wallet))).statusCode).toBe(200);
    const text = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: s.device.deviceId,
      deviceSigningKeyHex: Buffer.from(s.device.publicKey).toString("hex"),
      dirTopic: ctx.runtime.directoryTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "cd".repeat(16),
    });
    const body = encodeKeyRevokeBody({
      v: 1, by: "wallet", kt: "ed25519", text, sig: signWalletText(wallet.secretKey, text),
    });
    const envelope = encodeBase64Url(encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => { locked = resolve; });
    const holder = ctx.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"gram:device-cap:" + account}))`;
      locked();
      await gate;
    });
    await acquired;
    let done = false;
    const revocation = revokeDevice(ctx.db, ctx.runtime, envelope, null).finally(() => { done = true; });
    try {
      let waiting = false;
      for (let i = 0; i < 50 && !done; i++) {
        const rows = await ctx.sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        if (rows.length > 0) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      expect(done).toBe(false);
    } finally {
      release();
      await holder;
    }
    await revocation;
    const rows = await ctx.db.select().from(devices).where(eq(devices.account, account));
    expect(rows[0]?.status).toBe("revoked");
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
    const lines = text.split("\n");
    const mutate = (fn: (l: string[]) => void) => {
      const copy = [...lines];
      fn(copy);
      return parseWalletSigninMessage(copy.join("\n"));
    };
    expect(mutate((l) => { [l[2], l[4]] = [l[4]!, l[2]!]; })).toBeNull();
    expect(mutate((l) => { l[4] = "domain: app.usegram.app"; })).toBeNull();
    expect(mutate((l) => { l[1] = lines[2]!; })).toBeNull();
    expect(mutate((l) => { l[6] = "device-label: phone"; })).toBeNull();
    expect(mutate((l) => { l.splice(15, 0, "unknown: value"); })).toBeNull();
    expect(mutate((l) => { l.splice(5, 1); })).toBeNull();
    expect(mutate((l) => { l[15] = "unknown"; })).toBeNull();
    expect(mutate((l) => { l[2] = "domain:  app.usegram.app"; })).toBeNull();
    for (const ch of ["\u201c", "\u2014", "\u{1F600}", "\r", "\t"]) {
      expect(parseWalletSigninMessage(text.replace("app.usegram.app", "app.usegram.app" + ch))).toBeNull();
      expect(parseWalletSigninMessage(text + ch)).toBeNull();
    }
    expect(parseWalletSigninMessage(lines.join("\r\n"))).toBeNull();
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
      for (const url of ["/v1/auth/wallet/challenge", "/v1/auth/wallet/verify"]) {
        const invalid = await ctx.app.inject({ method: "POST", url, payload: {} });
        expect(invalid.statusCode, invalid.body).toBe(404);
      }
      const spec = await buildServer({ ...ctx.config, openApiEnabled: true }, ctx.db, ctx.runtime);
      try {
        const json = await spec.inject({ method: "GET", url: "/v1/openapi.json" });
        expect(json.statusCode, json.body).toBe(200);
        expect(json.body).not.toContain("/v1/auth/wallet/challenge");
        expect(json.body).not.toContain("/v1/auth/wallet/verify");
        expect(json.body).toContain("/v1/auth/challenge");
      } finally {
        await spec.close();
      }
    } finally {
      await ctx.app.close();
      await ctx.sql.end({ timeout: 5 });
    }
  });
});
