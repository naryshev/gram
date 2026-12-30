import { deriveDeviceId, encodeBase64Url } from "@gram/protocol";
import {
  POLICY_EXTENSION_TYPE,
  deviceIdentity,
  loadSuite,
  type DeviceMaterial,
  type KeyStore,
} from "@gram/crypto";
import {
  decode,
  defaultCapabilities,
  defaultCredentialTypes,
  encode,
  generateKeyPackageWithKey,
  generateSignatureKeyPair,
  mlsMessageEncoder,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
  protocolVersions,
  wireformats,
  mlsMessageDecoder,
  type CiphersuiteImpl,
  type KeyPackage,
  type PrivateKeyPackage,
} from "ts-mls";
import { indexedDbKeyStore } from "./keystore-idb.js";

export function decodeKeyPackageBytes(bytes: Uint8Array): KeyPackage {
  const decoded = mlsMessageDecoder(bytes, 0);
  if (!decoded) throw new Error("KeyPackage did not decode");
  const [message, consumed] = decoded;
  if (consumed !== bytes.length) throw new Error("KeyPackage has trailing bytes");
  if (message.wireformat !== wireformats.mls_key_package) {
    throw new Error("bytes are not a KeyPackage");
  }
  return message.keyPackage;
}

const DEVICE_KEY = "device-secret";
const WRAP_KEY = "mls-wrap-key";
const AUTH_SIGNING_KEY = "device-auth-key";
const VERSION = 0x01;
const AAD = new TextEncoder().encode("gram/device-key/v1");

/**
 * RFC 8410 PKCS#8 DER prefix for a 32-byte Ed25519 private key seed:
 * SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING { OCTET STRING (32 bytes) } }
 */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export interface StoredDevice {
  material: DeviceMaterial;
  privatePackage: PrivateKeyPackage;
  suite: CiphersuiteImpl;
  /**
   * Non-extractable WebCrypto Ed25519 CryptoKey stored in IndexedDB for signing
   * /v1/auth/challenge payloads without touching raw private key bytes. Undefined
   * only on runtimes that lack WebCrypto Ed25519 support (graceful fallback).
   */
  authSigningKey?: CryptoKey;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/**
 * Import the 32-byte Ed25519 seed as a non-extractable WebCrypto CryptoKey
 * ("Ed25519", usage: ["sign"]). Supported in iOS Safari 17+, Chrome 113+,
 * Firefox 129+, and Node 20+. Returns null if unsupported so callers fall back
 * to the wrapped MLS signature key.
 */
export async function importNonExtractableEd25519Key(
  signaturePrivateKey: Uint8Array,
): Promise<CryptoKey | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  let pkcs8: Uint8Array;
  if (signaturePrivateKey.length === 48 && signaturePrivateKey[0] === 0x30) {
    // ts-mls WebCrypto ciphersuite exports Ed25519 private keys in 48-byte PKCS#8 DER.
    pkcs8 = new Uint8Array(signaturePrivateKey);
  } else if (signaturePrivateKey.length === 32 || signaturePrivateKey.length === 64) {
    // Raw 32-byte seed or 64-byte (seed || pubkey).
    pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
    pkcs8.set(ED25519_PKCS8_PREFIX, 0);
    pkcs8.set(signaturePrivateKey.subarray(0, 32), ED25519_PKCS8_PREFIX.length);
  } else {
    return null;
  }
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      bufferOf(pkcs8),
      { name: "Ed25519" },
      false,
      ["sign"],
    );
  } catch {
    return null;
  } finally {
    pkcs8.fill(0);
  }
}

async function wrappingKey(store: KeyStore): Promise<CryptoKey> {
  const existing = await store.getKey(WRAP_KEY);
  if (existing) return existing;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const won = await store.putKey(WRAP_KEY, key);
  if (won) return key;
  const winner = await store.getKey(WRAP_KEY);
  if (!winner) throw new Error("wrapping key missing");
  return winner;
}

function encodePublicPackage(material: DeviceMaterial): Uint8Array {
  return encode(mlsMessageEncoder, {
    wireformat: wireformats.mls_key_package,
    version: protocolVersions.mls10,
    keyPackage: material.publicPackage,
  });
}

function encodeDeviceSecret(device: StoredDevice): Uint8Array {
  const publicPackage = encodePublicPackage(device.material);
  const privatePackage = encode(privateKeyPackageEncoder, device.privatePackage);
  const out = new Uint8Array(5 + publicPackage.length + privatePackage.length);
  out[0] = VERSION;
  new DataView(out.buffer).setUint32(1, publicPackage.length);
  out.set(publicPackage, 5);
  out.set(privatePackage, 5 + publicPackage.length);
  return out;
}

export async function createDevice(accountId: string): Promise<StoredDevice> {
  const suite = await loadSuite();
  const signatureKeyPair = await generateSignatureKeyPair(suite);
  const deviceId = deriveDeviceId(signatureKeyPair.publicKey);
  const identity = deviceIdentity("mainnet", accountId, deviceId);
  const capabilities = defaultCapabilities();
  const generated = await generateKeyPackageWithKey({
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(identity),
    },
    cipherSuite: suite,
    capabilities: {
      ...capabilities,
      extensions: [...capabilities.extensions, POLICY_EXTENSION_TYPE],
    },
    signatureKeyPair,
  });
  const authSigningKey = await importNonExtractableEd25519Key(
    generated.privatePackage.signaturePrivateKey,
  );
  return {
    suite,
    privatePackage: generated.privatePackage,
    ...(authSigningKey ? { authSigningKey } : {}),
    material: {
      network: "mainnet",
      account: accountId,
      deviceId,
      identity,
      publicPackage: generated.publicPackage,
    },
  };
}

export async function saveDevice(store: KeyStore, device: StoredDevice): Promise<void> {
  const key = await wrappingKey(store);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encodeDeviceSecret(device);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: bufferOf(iv), additionalData: bufferOf(AAD) },
      key,
      bufferOf(plain),
    ),
  );
  plain.fill(0);
  const wrapped = new Uint8Array(1 + iv.length + cipher.length);
  wrapped[0] = VERSION;
  wrapped.set(iv, 1);
  wrapped.set(cipher, 13);
  await store.put(DEVICE_KEY, wrapped);

  const authKey =
    device.authSigningKey ??
    (await importNonExtractableEd25519Key(device.privatePackage.signaturePrivateKey));
  if (authKey) {
    device.authSigningKey = authKey;
    // Replace any previous device's auth key when rotating after revocation.
    await store.del(AUTH_SIGNING_KEY);
    await store.putKey(AUTH_SIGNING_KEY, authKey);
  }
}

export async function hasStoredDeviceKey(store: KeyStore): Promise<boolean> {
  const [key, wrapped] = await Promise.all([store.getKey(WRAP_KEY), store.get(DEVICE_KEY)]);
  return Boolean(key && wrapped && wrapped[0] === VERSION && wrapped.length > 13);
}

export async function hasStoredDeviceForAccount(accountId: string): Promise<boolean> {
  try {
    return await hasStoredDeviceKey(indexedDbKeyStore(`${accountId}:device`));
  } catch {
    return false;
  }
}

export async function loadDevice(store: KeyStore, accountId: string): Promise<StoredDevice | null> {
  const key = await store.getKey(WRAP_KEY);
  const wrapped = await store.get(DEVICE_KEY);
  if (!key || !wrapped || wrapped[0] !== VERSION || wrapped.length <= 13) return null;
  try {
    const decrypted = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: bufferOf(wrapped.subarray(1, 13)),
          additionalData: bufferOf(AAD),
        },
        key,
        bufferOf(wrapped.subarray(13)),
      ),
    );
    // ts-mls decoders keep views into the input buffer, so do not zero it after decode.
    const plain = new Uint8Array(decrypted);
    decrypted.fill(0);
    const publicLen = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(1);
    const publicPackage = decodeKeyPackageBytes(plain.subarray(5, 5 + publicLen));
    const privatePackage = decode(privateKeyPackageDecoder, plain.subarray(5 + publicLen));
    if (!privatePackage) return null;
    const deviceId = deriveDeviceId(publicPackage.leafNode.signaturePublicKey);
    // Load or lazily migrate the non-extractable WebCrypto Ed25519 signing key.
    let authSigningKey = await store.getKey(AUTH_SIGNING_KEY);
    if (!authSigningKey) {
      const migrated = await importNonExtractableEd25519Key(privatePackage.signaturePrivateKey);
      if (migrated) {
        await store.putKey(AUTH_SIGNING_KEY, migrated);
        authSigningKey = (await store.getKey(AUTH_SIGNING_KEY)) ?? migrated;
      }
    }
    return {
      suite: await loadSuite(),
      privatePackage,
      ...(authSigningKey ? { authSigningKey } : {}),
      material: {
        network: "mainnet",
        account: accountId,
        deviceId,
        identity: deviceIdentity("mainnet", accountId, deviceId),
        publicPackage,
      },
    };
  } catch {
    return null;
  }
}

export function signingKeyHex(material: DeviceMaterial): string {
  return bytesToHex(material.publicPackage.leafNode.signaturePublicKey);
}

export function devicePkB64(device: StoredDevice): string {
  return encodeBase64Url(device.material.publicPackage.leafNode.signaturePublicKey);
}

export async function signDeviceAuth(device: StoredDevice, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  if (device.authSigningKey && typeof crypto !== "undefined" && crypto.subtle) {
    try {
      const sigBuf = await crypto.subtle.sign(
        { name: "Ed25519" },
        device.authSigningKey,
        bufferOf(bytes),
      );
      return encodeBase64Url(new Uint8Array(sigBuf));
    } catch {
      // Fall back to MLS suite signer if WebCrypto Ed25519 sign fails.
    }
  }
  const signature = await device.suite.signature.sign(
    device.privatePackage.signaturePrivateKey,
    bytes,
  );
  return encodeBase64Url(signature);
}
