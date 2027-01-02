/**
 * Fallbacks for browsers without WebCrypto Ed25519 / X25519.
 *
 * ts-mls 2.0 picks the WebCrypto Ed25519 implementation whenever
 * `crypto.subtle` exists, and @hpke/core's DHKEM(X25519) is WebCrypto-only.
 * WebCrypto Ed25519 shipped in Chrome/WebView 137 and X25519 in 133, so older
 * Android Chrome fails device creation with "Signature key generation failed"
 * (cause: NotSupportedError) and, before 133, "HPKE generateKeyPair failed".
 *
 * This module probes each native algorithm once, caches the answer, and swaps in
 * a pure-JS implementation (@noble/curves Ed25519, @hpke/common's noble-based
 * X25519 DHKEM) only when the native one is missing. Byte formats are identical:
 * Ed25519 private keys stay 48-byte PKCS8, public keys and signatures stay
 * 32/64-byte raw, and X25519 HPKE keys stay 32-byte raw.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import type { CiphersuiteImpl, Hpke, PrivateKey, PublicKey } from "ts-mls";

export type CurveSupport = "native" | "fallback";

let ed25519Probe: Promise<CurveSupport> | null = null;
let x25519Probe: Promise<CurveSupport> | null = null;

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function logFallback(algorithm: string, reason: unknown): void {
  if (import.meta.env.DEV) {
    console.warn(
      `[gram] WebCrypto ${algorithm} unavailable (${describeError(reason)}); using the JS fallback`,
    );
  }
}

function isUnsupported(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    (cause as { name?: unknown }).name === "NotSupportedError"
  );
}

/** Probe native Ed25519 once (generate, export, sign, verify) and cache the result. */
export function ed25519Support(): Promise<CurveSupport> {
  if (ed25519Probe) return ed25519Probe;
  const probe: Promise<CurveSupport> = (async (): Promise<CurveSupport> => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      logFallback("Ed25519", new Error("crypto.subtle missing"));
      return "fallback";
    }
    if (typeof subtle.generateKey !== "function") {
      logFallback("Ed25519", new Error("crypto.subtle.generateKey missing"));
      return "fallback";
    }
    try {
      const pair = (await subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
      const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
      const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
      const message = new Uint8Array([0x67, 0x72, 0x61, 0x6d]);
      const signature = await subtle.sign("Ed25519", pair.privateKey, message);
      const ok = await subtle.verify("Ed25519", pair.publicKey, signature, message);
      pkcs8.fill(0);
      if (!ok || raw.length !== 32) throw new Error("Ed25519 self-test failed");
      return "native";
    } catch (cause) {
      if (!isUnsupported(cause)) throw cause;
      logFallback("Ed25519", cause);
      return "fallback";
    }
  })().catch((cause: unknown): CurveSupport => {
    if (ed25519Probe === probe) ed25519Probe = null;
    throw cause;
  });
  ed25519Probe = probe;
  return probe;
}

/** Probe native X25519 once (generate, export, deriveBits) and cache the result. */
export function x25519Support(): Promise<CurveSupport> {
  if (x25519Probe) return x25519Probe;
  const probe: Promise<CurveSupport> = (async (): Promise<CurveSupport> => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      logFallback("X25519", new Error("crypto.subtle missing"));
      return "fallback";
    }
    if (typeof subtle.generateKey !== "function") {
      logFallback("X25519", new Error("crypto.subtle.generateKey missing"));
      return "fallback";
    }
    try {
      const a = (await subtle.generateKey("X25519", true, ["deriveBits"])) as CryptoKeyPair;
      const b = (await subtle.generateKey("X25519", true, ["deriveBits"])) as CryptoKeyPair;
      const bPub = await subtle.exportKey("raw", b.publicKey);
      const bits = await subtle.deriveBits({ name: "X25519", public: b.publicKey }, a.privateKey, 256);
      new Uint8Array(bits).fill(0);
      if (bPub.byteLength !== 32) throw new Error("X25519 self-test failed");
      return "native";
    } catch (cause) {
      if (!isUnsupported(cause)) throw cause;
      logFallback("X25519", cause);
      return "fallback";
    }
  })().catch((cause: unknown): CurveSupport => {
    if (x25519Probe === probe) x25519Probe = null;
    throw cause;
  });
  x25519Probe = probe;
  return probe;
}

/** Test hook: forget cached probe results. */
export function resetCurveSupportForTests(): void {
  ed25519Probe = null;
  x25519Probe = null;
}

// RFC 8410 PKCS8 prefix for an Ed25519 private key, followed by the 32-byte seed.
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function seedToPkcs8(seed: Uint8Array): Uint8Array {
  const out = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
  out.set(ED25519_PKCS8_PREFIX, 0);
  out.set(seed, ED25519_PKCS8_PREFIX.length);
  return out;
}

/** Accept the same private-key encodings ts-mls accepts: 32-byte seed, 48-byte PKCS8, 64-byte expanded. */
function ed25519Seed(signKey: Uint8Array): Uint8Array {
  if (signKey.length === 32) return signKey;
  if (signKey.length === 48) {
    for (let i = 0; i < ED25519_PKCS8_PREFIX.length; i++) {
      if (signKey[i] !== ED25519_PKCS8_PREFIX[i]) throw new Error("unsupported Ed25519 PKCS8 key");
    }
    return signKey.subarray(16, 48);
  }
  if (signKey.length === 64) return signKey.subarray(0, 32);
  throw new Error("unsupported Ed25519 private key length");
}

/** Detect Ed25519 torsion-subgroup keys, including non-canonical encodings. */
export function isSmallOrderEd25519Key(publicKey: Uint8Array): boolean {
  if (publicKey.length !== 32) return false;
  try {
    // Decode permissive encodings only to detect and reject weak keys.
    return ed25519.Point.fromBytes(publicKey, true).isSmallOrder();
  } catch {
    return false;
  }
}

function rejectSmallOrderKeys(signature: CiphersuiteImpl["signature"]): CiphersuiteImpl["signature"] {
  return {
    keygen: () => signature.keygen(),
    sign: (signKey, message) => signature.sign(signKey, message),
    async verify(publicKey, message, sig) {
      if (isSmallOrderEd25519Key(publicKey)) return false;
      return signature.verify(publicKey, message, sig);
    },
  };
}

export function nobleEd25519Signature(): CiphersuiteImpl["signature"] {
  return {
    async keygen() {
      const seed = ed25519.utils.randomSecretKey();
      try {
        return { signKey: seedToPkcs8(seed), publicKey: ed25519.getPublicKey(seed) };
      } finally {
        seed.fill(0);
      }
    },
    async sign(signKey, message) {
      return ed25519.sign(message, ed25519Seed(signKey));
    },
    async verify(publicKey, message, signature) {
      if (isSmallOrderEd25519Key(publicKey)) return false;
      try {
        // zip215: false follows RFC 8032, matching WebCrypto verification.
        return ed25519.verify(signature, message, publicKey, { zip215: false });
      } catch {
        return false;
      }
    },
  };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function jsX25519Hpke(native: Hpke): Promise<Hpke> {
  const [{ CipherSuite, Aes128Gcm, HkdfSha256 }, { Dhkem, XCurveDhkemPrimitives, x25519 }] =
    await Promise.all([import("@hpke/core"), import("@hpke/common")]);
  // Dhkem and CipherSuite each stamp their own suite id onto their KDF, so they
  // must not share one HkdfSha256 instance (DeriveKeyPair would use the wrong id).
  const kemKdf = new HkdfSha256();
  const kem = new Dhkem(0x0020, new XCurveDhkemPrimitives("X25519", 32, x25519, kemKdf), kemKdf);
  // The base Dhkem leaves its sizes at 0; @hpke/core's DhkemX25519HkdfSha256 sets
  // them after super(). With secretSize 0 the KEM shared secret would be empty.
  Object.defineProperties(kem, {
    secretSize: { value: 32 },
    encSize: { value: 32 },
    publicKeySize: { value: 32 },
    privateKeySize: { value: 32 },
  });
  const cs = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  return {
    async open(privateKey, kemOutput, ciphertext, info, aad) {
      const result = await cs.open(
        { recipientKey: privateKey, enc: toArrayBuffer(kemOutput), info: toArrayBuffer(info) },
        toArrayBuffer(ciphertext),
        aad ? toArrayBuffer(aad) : new ArrayBuffer(0),
      );
      return new Uint8Array(result);
    },
    async seal(publicKey, plaintext, info, aad) {
      const result = await cs.seal(
        { recipientPublicKey: publicKey, info: toArrayBuffer(info) },
        toArrayBuffer(plaintext),
        aad ? toArrayBuffer(aad) : new ArrayBuffer(0),
      );
      return { ct: new Uint8Array(result.ct), enc: new Uint8Array(result.enc) };
    },
    async exportSecret(publicKey, exporterContext, length, info) {
      const context = await cs.createSenderContext({
        recipientPublicKey: publicKey,
        info: toArrayBuffer(info),
      });
      return {
        enc: new Uint8Array(context.enc),
        secret: new Uint8Array(await context.export(toArrayBuffer(exporterContext), length)),
      };
    },
    async importSecret(privateKey, exporterContext, kemOutput, length, info) {
      const context = await cs.createRecipientContext({
        recipientKey: privateKey,
        info: toArrayBuffer(info),
        enc: toArrayBuffer(kemOutput),
      });
      return new Uint8Array(await context.export(toArrayBuffer(exporterContext), length));
    },
    async importPrivateKey(k: Uint8Array): Promise<PrivateKey> {
      return (await cs.kem.deserializePrivateKey(toArrayBuffer(k))) as PrivateKey;
    },
    async importPublicKey(k: Uint8Array): Promise<PublicKey> {
      return (await cs.kem.deserializePublicKey(toArrayBuffer(k))) as PublicKey;
    },
    async exportPublicKey(k) {
      return new Uint8Array(await cs.kem.serializePublicKey(k));
    },
    async exportPrivateKey(k) {
      return new Uint8Array(await cs.kem.serializePrivateKey(k));
    },
    // AES-GCM and HKDF are native everywhere Gram runs; keep ts-mls's own AEAD.
    encryptAead: (key, nonce, aad, plaintext) => native.encryptAead(key, nonce, aad, plaintext),
    decryptAead: (key, nonce, aad, ciphertext) => native.decryptAead(key, nonce, aad, ciphertext),
    async deriveKeyPair(ikm) {
      const kp = await cs.kem.deriveKeyPair(toArrayBuffer(ikm));
      return { privateKey: kp.privateKey as PrivateKey, publicKey: kp.publicKey as PublicKey };
    },
    async generateKeyPair() {
      const kp = await cs.kem.generateKeyPair();
      return { privateKey: kp.privateKey as PrivateKey, publicKey: kp.publicKey as PublicKey };
    },
    keyLength: native.keyLength,
    nonceLength: native.nonceLength,
  };
}

/** Use JS implementations when native curves are missing, and reject small-order Ed25519 keys on both paths. */
export async function withCurveFallbacks(suite: CiphersuiteImpl): Promise<CiphersuiteImpl> {
  const [ed, x] = await Promise.all([ed25519Support(), x25519Support()]);
  return {
    ...suite,
    signature: rejectSmallOrderKeys(ed === "native" ? suite.signature : nobleEd25519Signature()),
    hpke: x === "native" ? suite.hpke : await jsX25519Hpke(suite.hpke),
  };
}

export const DEVICE_KEY_SETUP_FAILED_MESSAGE =
  "Could not set up this device's encryption keys. Update your browser and try again.";

/** Log the real key-setup error in dev; show a short, safe message in production. */
export function deviceKeySetupError(cause: unknown): Error {
  if (import.meta.env.DEV) {
    const inner = cause instanceof Error ? cause.cause : undefined;
    console.error("[gram] device key setup failed", cause, inner ?? "");
    return cause instanceof Error ? cause : new Error(String(cause));
  }
  return new Error(DEVICE_KEY_SETUP_FAILED_MESSAGE, { cause });
}
