import { x25519 } from "@noble/curves/ed25519.js";
import type { DeviceKeyStore } from "./keystore-idb.js";
import { indexedDbKeyStore } from "./keystore-idb.js";
import { loadDevice } from "./device-keys.js";
import { decodeB64Url, encodeB64Url, keyIdOf, verifyEd25519 } from "./app-registry.js";
import { isAppId, validContextTitle } from "./app-text.js";
import { parseAccountId } from "./account.js";
import { isObject, type MessagingApi } from "./messaging-api.js";

export const CONTEXT_SUITE = "HPKE-v1-0020-0001-0001";
const CT_LENGTHS = new Set([1040, 2064, 4112]);
const WRAP_KEY = "mls-wrap-key";
const CONTEXT_KEY_RECORD = "gram-context-key";
const HANDLE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const te = new TextEncoder();

export interface ContextKeyPair {
  deviceId: string;
  privateKey: Uint8Array;
  keyId: string;
}

export interface OpenedContext {
  kind: "listing" | "order" | "support" | "custom";
  title: string;
  url: string | null;
}

export function isConversationHandle(value: unknown): value is string {
  return typeof value === "string" && HANDLE_RE.test(value);
}

export function isSmallOrderX25519(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return true;
  try {
    return x25519.getSharedSecret(new Uint8Array(32).fill(9), bytes).every((b) => b === 0);
  } catch {
    return true;
  }
}

async function wrap(key: CryptoKey, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain.slice()));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

async function unwrap(key: CryptoKey, record: Uint8Array): Promise<Uint8Array | null> {
  if (record.length <= 12) return null;
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: record.slice(0, 12) }, key, record.slice(12)),
    );
  } catch {
    return null;
  }
}

/** Loads this device's context key, creating and publishing it once when missing. */
export async function ensureContextKey(account: string, api: MessagingApi): Promise<ContextKeyPair | null> {
  const deviceStore: DeviceKeyStore = indexedDbKeyStore(account + ":device");
  const device = await loadDevice(deviceStore, account).catch(() => null);
  if (!device) return null;
  const wrapKey = (await deviceStore.getKey(WRAP_KEY)) ?? null;
  if (!wrapKey) return null;
  const deviceId = device.material.deviceId;
  const store = indexedDbKeyStore(account + ":context");
  const saved = await store.get(CONTEXT_KEY_RECORD);
  if (saved) {
    const plain = await unwrap(wrapKey, saved);
    if (plain && plain.length === 32) {
      return { deviceId, privateKey: plain, keyId: await keyIdOf(x25519.getPublicKey(plain)) };
    }
  }
  const privateKey = x25519.utils.randomSecretKey();
  const publicB64 = encodeB64Url(x25519.getPublicKey(privateKey));
  const signed = JSON.stringify(["gram/context/device-key/v1", "hedera:mainnet", account, deviceId, publicB64]);
  const signature = await device.suite.signature.sign(device.privatePackage.signaturePrivateKey, te.encode(signed));
  await api.send(account, "PUT", "/v1/me/context-keys/current", {
    publicKey: publicB64,
    signature: encodeB64Url(signature),
  });
  await store.put(CONTEXT_KEY_RECORD, await wrap(wrapKey, privateKey));
  return { deviceId, privateKey, keyId: await keyIdOf(x25519.getPublicKey(privateKey)) };
}

function unpad(padded: Uint8Array): Uint8Array | null {
  if (![1024, 2048, 4096].includes(padded.length)) return null;
  const len = (padded[0]! << 8) | padded[1]!;
  if (len > padded.length - 2) return null;
  for (let i = 2 + len; i < padded.length; i += 1) if (padded[i] !== 0) return null;
  return padded.subarray(2, 2 + len);
}

async function hpkeOpen(privateKey: Uint8Array, enc: Uint8Array, ct: Uint8Array, info: Uint8Array, aad: Uint8Array) {
  const { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256, Aes128Gcm } = await import("@hpke/core");
  const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  const recipientKey = await suite.kem.deserializePrivateKey(privateKey as unknown as ArrayBuffer);
  return new Uint8Array(
    await suite.open(
      { recipientKey, enc: enc as unknown as ArrayBuffer, info: info as unknown as ArrayBuffer },
      ct as unknown as ArrayBuffer,
      aad as unknown as ArrayBuffer,
    ),
  );
}

export interface ContextSignerCheck {
  appSigningKey: Uint8Array;
  appSigningKeyId: string;
  /** Signing key of `<account>/<deviceId>` only if its directory binding verifies and it is active. */
  deviceKey(account: string, deviceId: string): Promise<Uint8Array | null>;
}

/**
 * Opens a context envelope sealed to this device. Null unless addressed to this device
 * and key, padding is valid, the inner signature verifies, the canonical JSON matches,
 * and the title passes validation (invalid titles reject the whole context).
 */
export async function openContextEnvelope(input: {
  sealed: unknown;
  account: string;
  key: ContextKeyPair;
  conversationHandle: string;
  appId: string;
  revision: number;
  signers: ContextSignerCheck;
}): Promise<OpenedContext | null> {
  const { sealed, account, key, conversationHandle, appId, revision } = input;
  if (!isObject(sealed)) return null;
  if (sealed.v !== 1 || sealed.suite !== CONTEXT_SUITE) return null;
  if (sealed.account !== account || sealed.deviceId !== key.deviceId || sealed.keyId !== key.keyId) return null;
  if (!isConversationHandle(conversationHandle) || !isAppId(appId)) return null;
  if (!Number.isInteger(revision) || revision < 1) return null;
  const enc = decodeB64Url(sealed.enc, 32);
  const ct = decodeB64Url(sealed.ct);
  if (!enc || !ct || !CT_LENGTHS.has(ct.length) || isSmallOrderX25519(enc)) return null;
  const fields = [conversationHandle, appId, String(revision), account, key.deviceId, key.keyId];
  const info = te.encode(JSON.stringify(["gram/context/hpke/v1", "hedera:mainnet", ...fields]));
  const aad = te.encode(JSON.stringify(["gram/context/aad/v1", CONTEXT_SUITE, "hedera:mainnet", ...fields]));
  let padded: Uint8Array;
  try {
    padded = await hpkeOpen(key.privateKey, enc, ct, info, aad);
  } catch {
    return null;
  }
  const plain = unpad(padded);
  if (!plain) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch {
    return null;
  }
  if (!isObject(parsed) || Object.keys(parsed).sort().join(",") !== "context,sig,signerId,signerType") return null;
  const ctx = parsed.context;
  if (!isObject(ctx) || Object.keys(ctx).join(",") !== "kind,externalId,title,url") return null;
  const { kind, externalId, title, url } = ctx;
  if (kind !== "listing" && kind !== "order" && kind !== "support" && kind !== "custom") return null;
  if (typeof externalId !== "string" || !/^[\x20-\x7E]{1,128}$/.test(externalId)) return null;
  if (url !== null && (typeof url !== "string" || url.length > 512)) return null;
  const signerType = parsed.signerType;
  const signerId = parsed.signerId;
  if ((signerType !== "app" && signerType !== "device") || typeof signerId !== "string") return null;
  const sig = decodeB64Url(parsed.sig, 64);
  if (!sig) return null;
  const validTitle = validContextTitle(title);
  if (validTitle === null) return null;
  const contextJson = JSON.stringify({ kind, externalId, title, url });
  const sigInput = te.encode(
    JSON.stringify([
      "gram/context/sig/v1",
      CONTEXT_SUITE,
      "hedera:mainnet",
      conversationHandle,
      appId,
      String(revision),
      signerType,
      signerId,
      contextJson,
    ]),
  );
  let signerKey: Uint8Array | null = null;
  if (signerType === "app") {
    if (signerId !== input.signers.appSigningKeyId) return null;
    signerKey = input.signers.appSigningKey;
  } else {
    const m = /^(0\.0\.(?:0|[1-9][0-9]*))\/([0-9a-f]{16})$/.exec(signerId);
    if (!m || !parseAccountId(m[1]!).ok) return null;
    signerKey = await input.signers.deviceKey(m[1]!, m[2]!);
  }
  if (!signerKey || !verifyEd25519(sig, sigInput, signerKey)) return null;
  return { kind, title: validTitle, url: url as string | null };
}

/** https URL whose host is exactly one of the app's verified domains, else null. */
export function allowedContextUrl(raw: string | null, domains: readonly string[]): string | null {
  if (!raw || raw.length > 512 || raw !== raw.trim() || !raw.startsWith("https://")) return null;
  const authority = raw.slice(8).split(/[/?#]/)[0] ?? "";
  if (!authority || /[@:\\]/.test(authority)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  if (authority.toLowerCase() !== parsed.hostname) return null;
  return domains.includes(parsed.hostname) ? parsed.href : null;
}
