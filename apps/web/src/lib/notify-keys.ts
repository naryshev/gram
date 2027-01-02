import { ed25519 } from "@noble/curves/ed25519.js";
import type { KeyStore } from "@gram/crypto";
import { isSmallOrderEd25519Key, x25519Support } from "./curve-fallback.js";
import type { StoredDevice } from "./device-keys.js";
import type { DeviceKeyStore } from "./keystore-idb.js";
import {
  decodeCanonicalBase64Url,
  encodeCanonicalBase64Url,
  isSmallOrderX25519Key,
  isValidAccount,
  isValidDeviceId,
} from "./notify-guards.js";
import type { NotifyDeviceKeyRecord } from "./notify-api.js";

const NOTIFY_PRIV_KEY = "notify-x25519-priv";
const NOTIFY_WRAP_KEY = "notify-wrap-key";
const NOTIFY_WRAPPED_BYTES = "notify-x25519-wrapped";
const NOTIFY_META_KEY = "notify-x25519-meta";
const WRAP_VERSION = 0x01;
const WRAP_AAD = new TextEncoder().encode("gram/notify-key/v1");

interface NotifyKeyMeta {
  v: 1;
  mode: "native" | "wrapped";
  deviceId: string;
  publicKey: string;
}

export type LoadedNotifyKey =
  | {
      mode: "native";
      deviceId: string;
      publicKeyBytes: Uint8Array;
      publicKeyB64: string;
      privateKey: CryptoKey;
    }
  | {
      mode: "wrapped";
      deviceId: string;
      publicKeyBytes: Uint8Array;
      publicKeyB64: string;
      privateKeyRaw: Uint8Array;
    };

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function getOrCreateWrapKey(store: KeyStore): Promise<CryptoKey> {
  const existing = await store.getKey(NOTIFY_WRAP_KEY);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const won = await store.putKey(NOTIFY_WRAP_KEY, key);
  if (won) return key;
  const winner = await store.getKey(NOTIFY_WRAP_KEY);
  if (!winner) throw new Error("notify wrapping key missing");
  return winner;
}

function readMeta(bytes: Uint8Array | undefined): NotifyKeyMeta | null {
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Partial<NotifyKeyMeta>;
    if (
      parsed.v !== 1 ||
      (parsed.mode !== "native" && parsed.mode !== "wrapped") ||
      !isValidDeviceId(parsed.deviceId) ||
      typeof parsed.publicKey !== "string"
    ) {
      return null;
    }
    const pub = decodeCanonicalBase64Url(parsed.publicKey, 32);
    if (!pub || isSmallOrderX25519Key(pub)) return null;
    return {
      v: 1,
      mode: parsed.mode,
      deviceId: parsed.deviceId,
      publicKey: parsed.publicKey,
    };
  } catch {
    return null;
  }
}

export async function deleteNotifyDeviceKey(store: DeviceKeyStore): Promise<void> {
  await Promise.all([
    store.del(NOTIFY_PRIV_KEY),
    store.del(NOTIFY_WRAPPED_BYTES),
    store.del(NOTIFY_META_KEY),
    store.del(NOTIFY_WRAP_KEY),
  ]);
}

export async function loadNotifyDeviceKey(
  store: DeviceKeyStore,
  deviceId: string,
): Promise<LoadedNotifyKey | null> {
  const meta = readMeta(await store.get(NOTIFY_META_KEY));
  if (!meta || meta.deviceId !== deviceId) return null;
  const publicKeyBytes = decodeCanonicalBase64Url(meta.publicKey, 32);
  if (!publicKeyBytes || isSmallOrderX25519Key(publicKeyBytes)) return null;

  if (meta.mode === "native") {
    const privateKey = await store.getKey(NOTIFY_PRIV_KEY);
    if (!privateKey) return null;
    return {
      mode: "native",
      deviceId,
      publicKeyBytes,
      publicKeyB64: meta.publicKey,
      privateKey,
    };
  }

  const [wrapKey, wrapped] = await Promise.all([
    store.getKey(NOTIFY_WRAP_KEY),
    store.get(NOTIFY_WRAPPED_BYTES),
  ]);
  if (!wrapKey || !wrapped || wrapped[0] !== WRAP_VERSION || wrapped.length <= 13) {
    return null;
  }
  try {
    const decrypted = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bufferOf(wrapped.subarray(1, 13)),
          additionalData: bufferOf(WRAP_AAD),
        },
        wrapKey,
        bufferOf(wrapped.subarray(13)),
      ),
    );
    if (decrypted.length !== 32) {
      decrypted.fill(0);
      return null;
    }
    return {
      mode: "wrapped",
      deviceId,
      publicKeyBytes,
      publicKeyB64: meta.publicKey,
      privateKeyRaw: decrypted,
    };
  } catch {
    return null;
  }
}

export async function loadOrCreateNotifyDeviceKey(
  store: DeviceKeyStore,
  deviceId: string,
  options?: { forceReplace?: boolean; forceWrapped?: boolean },
): Promise<LoadedNotifyKey> {
  if (!options?.forceReplace) {
    const existing = await loadNotifyDeviceKey(store, deviceId);
    if (existing) return existing;
  }

  await deleteNotifyDeviceKey(store);

  const useNative = !options?.forceWrapped && (await x25519Support()) === "native";
  if (useNative) {
    const pair = (await crypto.subtle.generateKey({ name: "X25519" }, false, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const publicKeyBytes = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    if (publicKeyBytes.length !== 32 || isSmallOrderX25519Key(publicKeyBytes)) {
      throw new Error("generated X25519 public key is invalid");
    }
    const publicKeyB64 = encodeCanonicalBase64Url(publicKeyBytes);
    const stored = await store.putKey(NOTIFY_PRIV_KEY, pair.privateKey);
    if (!stored) throw new Error("failed to store notify private key");
    const meta: NotifyKeyMeta = { v: 1, mode: "native", deviceId, publicKey: publicKeyB64 };
    await store.put(NOTIFY_META_KEY, new TextEncoder().encode(JSON.stringify(meta)));
    return {
      mode: "native",
      deviceId,
      publicKeyBytes,
      publicKeyB64,
      privateKey: pair.privateKey,
    };
  }

  const { x25519 } = await import("@hpke/common");
  const rawPriv = new Uint8Array(x25519.utils.randomSecretKey());
  const publicKeyBytes = new Uint8Array(x25519.getPublicKey(rawPriv));
  if (publicKeyBytes.length !== 32 || isSmallOrderX25519Key(publicKeyBytes)) {
    rawPriv.fill(0);
    throw new Error("generated X25519 public key is invalid");
  }
  const publicKeyB64 = encodeCanonicalBase64Url(publicKeyBytes);
  const wrapKey = await getOrCreateWrapKey(store);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: bufferOf(iv), additionalData: bufferOf(WRAP_AAD) },
      wrapKey,
      bufferOf(rawPriv),
    ),
  );
  const wrapped = new Uint8Array(1 + iv.length + cipher.length);
  wrapped[0] = WRAP_VERSION;
  wrapped.set(iv, 1);
  wrapped.set(cipher, 13);
  await store.put(NOTIFY_WRAPPED_BYTES, wrapped);
  const meta: NotifyKeyMeta = { v: 1, mode: "wrapped", deviceId, publicKey: publicKeyB64 };
  await store.put(NOTIFY_META_KEY, new TextEncoder().encode(JSON.stringify(meta)));
  return {
    mode: "wrapped",
    deviceId,
    publicKeyBytes,
    publicKeyB64,
    privateKeyRaw: rawPriv,
  };
}

export function notifyDeviceKeySignedPayload(
  account: string,
  deviceId: string,
  publicKeyB64: string,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify(["gram/notify/device-key/v1", "hedera:mainnet", account, deviceId, publicKeyB64]),
  );
}

export async function signNotifyDeviceKey(
  device: StoredDevice,
  publicKeyB64: string,
): Promise<{ publicKey: string; signature: string }> {
  const payload = notifyDeviceKeySignedPayload(
    device.material.account,
    device.material.deviceId,
    publicKeyB64,
  );
  const sig = await device.suite.signature.sign(device.privatePackage.signaturePrivateKey, payload);
  return {
    publicKey: publicKeyB64,
    signature: encodeCanonicalBase64Url(sig),
  };
}

export function verifyNotifyDeviceKeySignature(
  record: NotifyDeviceKeyRecord,
  deviceSigningKeyBytes: Uint8Array,
): boolean {
  if (!isValidAccount(record.account) || !isValidDeviceId(record.deviceId)) return false;
  if (deviceSigningKeyBytes.length !== 32 || isSmallOrderEd25519Key(deviceSigningKeyBytes)) {
    return false;
  }
  const pubBytes = decodeCanonicalBase64Url(record.publicKey, 32);
  if (!pubBytes || isSmallOrderX25519Key(pubBytes)) return false;
  const sigBytes = decodeCanonicalBase64Url(record.signature, 64);
  if (!sigBytes) return false;
  const payload = notifyDeviceKeySignedPayload(record.account, record.deviceId, record.publicKey);
  try {
    return ed25519.verify(sigBytes, payload, deviceSigningKeyBytes, { zip215: false });
  } catch {
    return false;
  }
}
