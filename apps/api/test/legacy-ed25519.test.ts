import { ed25519 } from "@noble/curves/ed25519.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  EnvelopeKind,
  buildBindingText,
  buildRevocationText,
  deriveDeviceId,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyDeviceSignature } from "../src/auth/crypto.js";
import { isUsableEd25519Key, verifyStrictEd25519 } from "../src/crypto/ed25519.js";
import { issueTokens } from "../src/auth/service.js";
import { consumeWsTicket, issueWsTicket } from "../src/auth/tickets.js";
import { verifyWalletSignature } from "../src/crypto/wallet.js";
import { devicePrepares, devices, refreshTokens } from "../src/db/schema.js";
import {
  generateAccountKey,
  generateDevice,
  insertActiveDevice,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

const IDENTITY = "01" + "00".repeat(31);
const WEAK_KEYS = [
  IDENTITY,
  "ec" + "ff".repeat(30) + "7f",
  "00".repeat(32),
  "00".repeat(31) + "80",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  // Non-canonical encodings and a negative-zero sign bit.
  "ed" + "ff".repeat(30) + "7f",
  "ee" + "ff".repeat(30) + "7f",
  "01" + "00".repeat(30) + "80",
];
const FORGED = Uint8Array.from(Buffer.from(IDENTITY + "00".repeat(32), "hex"));
const FORGED_B64 = encodeBase64Url(FORGED);

type Device = { publicKey: Uint8Array; devicePk: string; deviceId: string; secretKey?: Uint8Array };

function weakDevice(hex: string): Device {
  const publicKey = Uint8Array.from(Buffer.from(hex, "hex"));
  return { publicKey, devicePk: encodeBase64Url(publicKey), deviceId: deriveDeviceId(publicKey) };
}

function iso(offset = 0): string {
  return new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function walletMap(sig: Uint8Array): string {
  const inner = [0x1a, sig.length, ...sig];
  return encodeBase64Url(Uint8Array.from([0x0a, inner.length, ...inner]));
}

describe("legacy Ed25519 small-order hardening", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let seq = 0;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function fixture() {
    seq += 1;
    const account = "0.0." + (880000 + seq);
    const wallet = generateAccountKey();
    ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    return { account, wallet };
  }

  function post(url: string, payload: Record<string, unknown>) {
    seq += 1;
    return ctx.app.inject({
      method: "POST",
      url,
      payload,
      remoteAddress: "10.20." + Math.floor(seq / 250) + "." + ((seq % 250) + 1),
    });
  }

  async function removeDevice(device: Device) {
    await ctx.db.delete(devices).where(eq(devices.devicePk, device.devicePk));
  }

  async function status(account: string, device: Device) {
    const rows = await ctx.db
      .select({ status: devices.status })
      .from(devices)
      .where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId)));
    return rows[0]?.status;
  }

  // Seed a prepare row as if it had been created before the hardening.
  async function seededBinding(
    account: string,
    device: Device,
    installationId: string | null = null,
  ) {
    await ctx.db.insert(devicePrepares).values({
      account,
      devicePk: device.devicePk,
      deviceId: device.deviceId,
      inboxTopic: "0.0.100",
      expiresAt: new Date(Date.now() + 600_000),
      installationId,
    });
    return buildBindingText({
      network: "mainnet",
      account,
      deviceId: device.deviceId,
      deviceSigningKeyHex: Buffer.from(device.publicKey).toString("hex"),
      inboxTopic: "0.0.100",
      dirTopic: ctx.runtime.directoryTopic,
      issuedAt: iso(),
      expiresAt: iso(30 * 24 * 60 * 60 * 1000),
      nonce: "ab".repeat(16),
    });
  }

  function revoke(account: string, target: Device, signer: Device | null, walletSig?: string) {
    const text = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: target.deviceId,
      deviceSigningKeyHex: Buffer.from(target.publicKey).toString("hex"),
      dirTopic: ctx.runtime.directoryTopic,
      issuedAt: iso(),
      nonce: "cd".repeat(16),
    });
    const sig = signer
      ? signer.secretKey
        ? encodeBase64Url(ed25519.sign(deviceRevokeSigningBytes(text), signer.secretKey))
        : FORGED_B64
      : walletSig!;
    const body = signer
      ? encodeKeyRevokeBody({ v: 1, by: "device", signerDeviceId: signer.deviceId, text, sig })
      : encodeKeyRevokeBody({ v: 1, by: "wallet", kt: "ed25519", text, sig });
    return encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
    );
  }

  async function challenge(account: string, device: Device) {
    const res = await post("/v1/auth/challenge", { account, devicePk: device.devicePk });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as { nonce: string; text: string };
  }

  it("uses a forgery that permissive Ed25519 verification accepts for the identity key", () => {
    const weak = weakDevice(IDENTITY);
    const message = new TextEncoder().encode("legacy message");
    expect(ed25519.verify(FORGED, message, weak.publicKey)).toBe(true);
    expect(verifyDeviceSignature(weak.devicePk, "legacy message", FORGED_B64)).toBe(false);
    for (const hex of WEAK_KEYS) {
      expect(isUsableEd25519Key(weakDevice(hex).publicKey), hex).toBe(false);
    }
    expect(isUsableEd25519Key(generateDevice().publicKey)).toBe(true);
  });

  it.each(WEAK_KEYS)("prepare rejects weak device key %s without side effects", async (hex) => {
    const { account } = fixture();
    const weak = weakDevice(hex);
    const createTopic = vi.spyOn(ctx.runtime.relay, "createTopic");
    try {
      const res = await post("/v1/devices/prepare", { account, devicePk: weak.devicePk });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
      expect(createTopic).not.toHaveBeenCalled();
      expect(
        await ctx.db.select().from(devicePrepares).where(eq(devicePrepares.account, account)),
      ).toHaveLength(0);
    } finally {
      createTopic.mockRestore();
    }
  });

  it.each(WEAK_KEYS)(
    "register rejects weak device key %s even with a genuine wallet signature",
    async (hex) => {
      const { account, wallet } = fixture();
      const weak = weakDevice(hex);
      const text = await seededBinding(account, weak);
      const submit = vi.spyOn(ctx.runtime.relay, "submit");
      try {
        for (const sig of [signWalletText(wallet.secretKey, text), FORGED_B64]) {
          const res = await post("/v1/devices/register", { text, sig, keyType: "ed25519" });
          expect(res.statusCode, res.body).toBe(400);
          expect(res.json()).toMatchObject({
            error: { message: "device signing key is not a valid Ed25519 key" },
          });
        }
        expect(submit).not.toHaveBeenCalled();
        expect(await status(account, weak)).toBeUndefined();
      } finally {
        submit.mockRestore();
      }
    },
  );

  it.each(WEAK_KEYS)(
    "legacy wallet verification and registration reject weak mirror key %s",
    async (hex) => {
      const { account } = fixture();
      const device = generateDevice();
      const text = await seededBinding(account, device);
      for (const keyHex of [hex, "302a300506032b6570032100" + hex, "0x" + hex]) {
        for (const signatureMapB64url of [FORGED_B64, walletMap(FORGED)]) {
          expect(
            verifyWalletSignature({ text, signatureMapB64url, key: { type: "ED25519", keyHex } }),
            keyHex,
          ).toBe(false);
        }
      }
      ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: hex });
      const res = await post("/v1/devices/register", { text, sig: FORGED_B64, keyType: "ed25519" });
      expect(res.statusCode, res.body).toBe(401);
      expect(res.json()).toMatchObject({
        error: { message: "wallet signature verification failed" },
      });
      expect(await status(account, device)).toBeUndefined();
    },
  );

  it.each(WEAK_KEYS)(
    "/v1/auth/token issues no token for a previously stored weak device %s",
    async (hex) => {
      const { account } = fixture();
      const weak = weakDevice(hex);
      await insertActiveDevice(ctx.db, account, weak as ReturnType<typeof generateDevice>);
      try {
        const ch = await challenge(account, weak);
        const res = await post("/v1/auth/token", {
          account,
          devicePk: weak.devicePk,
          nonce: ch.nonce,
          sig: FORGED_B64,
        });
        expect(res.statusCode, res.body).toBe(401);
        expect(res.json()).toMatchObject({
          error: { code: "UNAUTHORIZED", message: "signature verification failed" },
        });
        expect(res.json().access).toBeUndefined();
        expect(res.json().refresh).toBeUndefined();
        expect(
          await ctx.db.select().from(refreshTokens).where(eq(refreshTokens.account, account)),
        ).toHaveLength(0);
        expect(verifyDeviceSignature(weak.devicePk, ch.text, FORGED_B64)).toBe(false);
      } finally {
        await removeDevice(weak);
      }
    },
  );

  it.each(WEAK_KEYS)(
    "replacement revoke rejects forged signature from weak device %s",
    async (hex) => {
      const { account, wallet } = fixture();
      const weak = weakDevice(hex);
      const installation = "install-legacy-ed25519-" + seq;
      await insertActiveDevice(ctx.db, account, weak as ReturnType<typeof generateDevice>);
      await ctx.db
        .update(devices)
        .set({ installationId: installation })
        .where(eq(devices.devicePk, weak.devicePk));
      const submit = vi.spyOn(ctx.runtime.relay, "submit");
      try {
        const next = generateDevice();
        const text = await seededBinding(account, next, installation);
        const res = await post("/v1/devices/register", {
          text,
          sig: signWalletText(wallet.secretKey, text),
          keyType: "ed25519",
          replaceRevokeEnvelope: revoke(account, weak, weak),
        });
        expect(res.statusCode, res.body).toBe(401);
        expect(res.json()).toMatchObject({
          error: { message: "device revoke signature verification failed" },
        });
        expect(submit).not.toHaveBeenCalled();
        expect(await status(account, weak)).toBe("active");
        expect(await status(account, next)).toBeUndefined();
      } finally {
        submit.mockRestore();
        await removeDevice(weak);
      }
    },
  );

  it.each(WEAK_KEYS)(
    "standalone revoke rejects forged signatures from weak device and wallet %s",
    async (hex) => {
      const { account } = fixture();
      const weak = weakDevice(hex);
      const target = generateDevice();
      await insertActiveDevice(ctx.db, account, weak as ReturnType<typeof generateDevice>);
      await insertActiveDevice(ctx.db, account, target);
      ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: hex });
      const submit = vi.spyOn(ctx.runtime.relay, "submit");
      try {
        const byDevice = await post("/v1/devices/revoke", {
          envelope: revoke(account, target, weak),
        });
        expect(byDevice.statusCode, byDevice.body).toBe(401);
        expect(byDevice.json()).toMatchObject({
          error: { message: "device revoke signature is invalid" },
        });

        const byWallet = await post("/v1/devices/revoke", {
          envelope: revoke(account, target, null, FORGED_B64),
        });
        expect(byWallet.statusCode, byWallet.body).toBe(401);
        expect(byWallet.json()).toMatchObject({
          error: { message: "wallet signature verification failed" },
        });

        expect(submit).not.toHaveBeenCalled();
        expect(await status(account, target)).toBe("active");
        expect(await status(account, weak)).toBe("active");
      } finally {
        submit.mockRestore();
        await removeDevice(weak);
      }
    },
  );

  it("accepts genuine Ed25519 prepare, register, token, replacement and revoke flows", async () => {
    const { account, wallet } = fixture();
    const first = generateDevice();
    const installation = "install-legacy-valid-" + seq;
    const prepared = await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      remoteAddress: "10.30.0.1",
      headers: { "x-gram-installation-id": installation },
      payload: { account, devicePk: first.devicePk },
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const text = (prepared.json() as { template: string }).template;
    const registered = await post("/v1/devices/register", {
      text,
      sig: signWalletText(wallet.secretKey, text),
      keyType: "ed25519",
    });
    expect(registered.statusCode, registered.body).toBe(200);

    const ch = await challenge(account, first);
    const token = await post("/v1/auth/token", {
      account,
      devicePk: first.devicePk,
      nonce: ch.nonce,
      sig: signAuthText(first.secretKey, ch.text),
    });
    expect(token.statusCode, token.body).toBe(200);
    expect((token.json() as { access: string }).access).toBeTruthy();

    const second = generateDevice();
    const secondText = await seededBinding(account, second, installation);
    const replaced = await post("/v1/devices/register", {
      text: secondText,
      sig: signWalletText(wallet.secretKey, secondText),
      keyType: "ed25519",
      replaceRevokeEnvelope: revoke(account, first, first),
    });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(await status(account, first)).toBe("revoked");

    const revoked = await post("/v1/devices/revoke", { envelope: revoke(account, second, second) });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(await status(account, second)).toBe("revoked");

    const signature = Buffer.from(signWalletText(wallet.secretKey, text), "base64url");
    for (const keyHex of [
      wallet.keyHex,
      "302a300506032b6570032100" + wallet.keyHex,
      "0x" + wallet.keyHex,
    ]) {
      for (const signatureMapB64url of [encodeBase64Url(signature), walletMap(signature)]) {
        expect(
          verifyWalletSignature({ text, signatureMapB64url, key: { type: "ED25519", keyHex } }),
        ).toBe(true);
      }
    }
  });

  it("rejects non-canonical signatures under a valid key", () => {
    const device = generateDevice();
    const wallet = generateAccountKey();
    const text = "strict signature";
    const L = 2n ** 252n + 27742317777372353535851937790883648493n;
    const malleate = (encoded: string) => {
      const sig = Buffer.from(encoded, "base64url");
      let s = 0n;
      for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sig[i]!);
      s += L;
      for (let i = 32; i < 64; i++) {
        sig[i] = Number(s & 255n);
        s >>= 8n;
      }
      return encodeBase64Url(sig);
    };
    expect(verifyDeviceSignature(device.devicePk, text, signAuthText(device.secretKey, text))).toBe(
      true,
    );
    expect(
      verifyDeviceSignature(device.devicePk, text, malleate(signAuthText(device.secretKey, text))),
    ).toBe(false);
    expect(
      verifyWalletSignature({
        text,
        signatureMapB64url: walletMap(
          Buffer.from(malleate(signWalletText(wallet.secretKey, text)), "base64url"),
        ),
        key: { type: "ED25519", keyHex: wallet.keyHex },
      }),
    ).toBe(false);
  });

  it.each(WEAK_KEYS)("rejects pre-existing sessions of stored weak device %s", async (hex) => {
    const { account } = fixture();
    const weak = weakDevice(hex);
    await insertActiveDevice(ctx.db, account, weak as ReturnType<typeof generateDevice>);
    try {
      // Simulate tokens issued before the hardening.
      const tokens = await issueTokens(
        ctx.db,
        ctx.config.jwtSecret,
        account,
        weak.devicePk,
        weak.deviceId,
      );
      const before = await ctx.db
        .select()
        .from(refreshTokens)
        .where(eq(refreshTokens.account, account));
      const expected = {
        error: {
          code: "DEVICE_NOT_ACTIVE",
          message: "device is not an active device of this account",
        },
      };

      const access = await ctx.app.inject({
        method: "GET",
        url: "/__test/session",
        headers: { authorization: "Bearer " + tokens.access },
      });
      expect(access.statusCode, access.body).toBe(401);
      expect(access.json()).toMatchObject(expected);

      seq += 1;
      const refresh = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        remoteAddress: "10.40.0." + ((seq % 250) + 1),
        headers: { authorization: "Bearer " + tokens.refresh },
      });
      expect(refresh.statusCode, refresh.body).toBe(401);
      expect(refresh.json()).toMatchObject(expected);
      expect(refresh.json().access).toBeUndefined();
      expect(refresh.json().refresh).toBeUndefined();
      expect(
        await ctx.db.select().from(refreshTokens).where(eq(refreshTokens.account, account)),
      ).toEqual(before);

      const ticket = await issueWsTicket(ctx.db, {
        account,
        deviceId: weak.deviceId,
        devicePk: weak.devicePk,
      });
      await expect(consumeWsTicket(ctx.db, ticket.ticket)).rejects.toMatchObject({
        status: 401,
      });
    } finally {
      await ctx.db.delete(refreshTokens).where(eq(refreshTokens.account, account));
      await removeDevice(weak);
    }
  });

  it("allows access and refresh for a device with a valid key", async () => {
    const { account } = fixture();
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device);
    const tokens = await issueTokens(
      ctx.db,
      ctx.config.jwtSecret,
      account,
      device.devicePk,
      device.deviceId,
    );
    const access = await ctx.app.inject({
      method: "GET",
      url: "/__test/session",
      headers: { authorization: "Bearer " + tokens.access },
    });
    expect(access.statusCode, access.body).toBe(200);
    const refresh = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      remoteAddress: "10.41.0.1",
      headers: { authorization: "Bearer " + tokens.refresh },
    });
    expect(refresh.statusCode, refresh.body).toBe(200);
    expect((refresh.json() as { access: string }).access).toBeTruthy();
  });

  it.each(WEAK_KEYS)(
    "prepare rejects weak mirror account key %s without side effects",
    async (hex) => {
      const { account } = fixture();
      const createTopic = vi.spyOn(ctx.runtime.relay, "createTopic");
      try {
        for (const keyHex of [hex, "302a300506032b6570032100" + hex, "0x" + hex]) {
          ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex });
          const res = await post("/v1/devices/prepare", {
            account,
            devicePk: generateDevice().devicePk,
          });
          expect(res.statusCode, res.body).toBe(400);
          expect(res.json()).toMatchObject({
            error: { code: "INVALID_REQUEST", message: "account key is missing or unsupported" },
          });
        }
        expect(createTopic).not.toHaveBeenCalled();
        expect(
          await ctx.db.select().from(devicePrepares).where(eq(devicePrepares.account, account)),
        ).toHaveLength(0);
      } finally {
        createTopic.mockRestore();
      }
    },
  );

  it("prepare accepts an ECDSA mirror account key", async () => {
    const { account } = fixture();
    const publicKey = secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true);
    ctx.fakeRelay.setAccountKey(account, {
      type: "ECDSA_SECP256K1",
      keyHex: Buffer.from(publicKey).toString("hex"),
    });
    const res = await post("/v1/devices/prepare", { account, devicePk: generateDevice().devicePk });
    expect(res.statusCode, res.body).toBe(200);
  });

  it("rejects a non-canonical R that ZIP215 verification accepts", () => {
    // R is encoded non-canonically (y = p, with the sign bit set).
    // The public key itself is a valid, canonical Ed25519 key.
    const key = Uint8Array.from(
      Buffer.from("ef4f62f8479733ad879cfaced3c89a9c39dd4fc795ef2efa1c3eafe4d729a081", "hex"),
    );
    const signature = Uint8Array.from(
      Buffer.from(
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" +
          "2bf26a03f5958fa28332d76516d85f2f25dd2d95223aa8481d5191a9ad1c1e09",
        "hex",
      ),
    );
    const message = new TextEncoder().encode("zip215 regression 0");
    expect(isUsableEd25519Key(key)).toBe(true);
    expect(ed25519.verify(signature, message, key, { zip215: true })).toBe(true);
    expect(verifyStrictEd25519(key, message, signature)).toBe(false);
  });

  it("keeps legacy ECDSA wallet verification", () => {
    const secret = secp256k1.utils.randomSecretKey();
    const publicKey = secp256k1.getPublicKey(secret, true);
    const text = "legacy ecdsa";
    const prefixed = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
    const sig = secp256k1.sign(keccak_256(prefixed), secret, { prehash: false });
    const key = {
      type: "ECDSA_SECP256K1" as const,
      keyHex: Buffer.from(publicKey).toString("hex"),
    };
    expect(verifyWalletSignature({ text, signatureMapB64url: encodeBase64Url(sig), key })).toBe(
      true,
    );
    expect(
      verifyWalletSignature({ text: text + "!", signatureMapB64url: encodeBase64Url(sig), key }),
    ).toBe(false);
  });
});
