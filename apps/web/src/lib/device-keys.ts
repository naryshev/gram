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
  defaultLifetime,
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
import { deviceKeySetupError, isSmallOrderEd25519Key, withCurveFallbacks } from "./curve-fallback.js";
import type { DeviceKeyStore } from "./keystore-idb.js";
import { rememberLocalDevice, sameDeviceBytes } from "./device-sync.js";

/** ts-mls suite with JS Ed25519/X25519 fallbacks on browsers lacking WebCrypto support. */
async function loadDeviceSuite(): Promise<CiphersuiteImpl> {
  return withCurveFallbacks(await loadSuite());
}

export function decodeKeyPackageBytes(bytes: Uint8Array): KeyPackage {
  const decoded = mlsMessageDecoder(bytes, 0);
  if (!decoded) throw new Error("KeyPackage did not decode");
  const [message, consumed] = decoded;
  if (consumed !== bytes.length) throw new Error("KeyPackage has trailing bytes");
  if (message.wireformat !== wireformats.mls_key_package) {
    throw new Error("bytes are not a KeyPackage");
  }
  if (isSmallOrderEd25519Key(message.keyPackage.leafNode.signaturePublicKey)) {
    throw new Error("KeyPackage has a small-order Ed25519 signature public key");
  }
  return message.keyPackage;
}

const DEVICE_KEY = "device-secret";
const WRAP_KEY = "mls-wrap-key";
const VERSION = 0x01;
const VERSION_WITH_PREVIOUS = 0x02;
const AAD = new TextEncoder().encode("gram/device-key/v1");
const PREVIOUS_PACKAGE_LIMIT = 3;
/** Rotate this long before `notAfter` so claimed packages stay inside their lifetime. */
export const KEYPACKAGE_ROTATE_BEFORE_SEC = 2 * 24 * 60 * 60;

export interface StoredKeyPackage {
  publicPackage: KeyPackage;
  privatePackage: PrivateKeyPackage;
}

export interface StoredDevice {
  material: DeviceMaterial;
  privatePackage: PrivateKeyPackage;
  suite: CiphersuiteImpl;
  previousPackages?: StoredKeyPackage[];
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
  const previous = device.previousPackages ?? [];
  if (previous.length === 0) {
    const out = new Uint8Array(5 + publicPackage.length + privatePackage.length);
    out[0] = VERSION;
    new DataView(out.buffer).setUint32(1, publicPackage.length);
    out.set(publicPackage, 5);
    out.set(privatePackage, 5 + publicPackage.length);
    return out;
  }
  const previousBytes = previous.map((item) => ({
    publicPackage: encode(mlsMessageEncoder, {
      wireformat: wireformats.mls_key_package,
      version: protocolVersions.mls10,
      keyPackage: item.publicPackage,
    }),
    privatePackage: encode(privateKeyPackageEncoder, item.privatePackage),
  }));
  let size = 10 + publicPackage.length + privatePackage.length;
  for (const item of previousBytes) size += 8 + item.publicPackage.length + item.privatePackage.length;
  const out = new Uint8Array(size);
  out[0] = VERSION_WITH_PREVIOUS;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(1, publicPackage.length);
  out.set(publicPackage, 5);
  let offset = 5 + publicPackage.length;
  view.setUint32(offset, privatePackage.length);
  offset += 4;
  out.set(privatePackage, offset);
  offset += privatePackage.length;
  out[offset] = previousBytes.length;
  offset += 1;
  for (const item of previousBytes) {
    view.setUint32(offset, item.publicPackage.length);
    offset += 4;
    out.set(item.publicPackage, offset);
    offset += item.publicPackage.length;
    view.setUint32(offset, item.privatePackage.length);
    offset += 4;
    out.set(item.privatePackage, offset);
    offset += item.privatePackage.length;
  }
  return out;
}

export function keyPackageNeedsRotation(device: StoredDevice, nowMs = Date.now()): boolean {
  const notAfter = Number(device.material.publicPackage.leafNode.lifetime.notAfter);
  if (!Number.isFinite(notAfter)) return true;
  return notAfter - Math.floor(nowMs / 1000) <= KEYPACKAGE_ROTATE_BEFORE_SEC;
}

export async function rotateKeyPackage(device: StoredDevice): Promise<StoredDevice> {
  const capabilities = defaultCapabilities();
  const generated = await generateKeyPackageWithKey({
    credential: {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(device.material.identity),
    },
    cipherSuite: device.suite,
    capabilities: {
      ...capabilities,
      extensions: [...capabilities.extensions, POLICY_EXTENSION_TYPE],
    },
    lifetime: defaultLifetime(),
    signatureKeyPair: {
      signKey: device.privatePackage.signaturePrivateKey,
      publicKey: device.material.publicPackage.leafNode.signaturePublicKey,
    },
  });
  const previous = [
    { publicPackage: device.material.publicPackage, privatePackage: device.privatePackage },
    ...(device.previousPackages ?? []),
  ].slice(0, PREVIOUS_PACKAGE_LIMIT);
  return {
    suite: device.suite,
    privatePackage: generated.privatePackage,
    previousPackages: previous,
    material: {
      ...device.material,
      publicPackage: generated.publicPackage,
    },
  };
}

export function keyPackagesForJoin(device: StoredDevice): StoredKeyPackage[] {
  return [
    { publicPackage: device.material.publicPackage, privatePackage: device.privatePackage },
    ...(device.previousPackages ?? []),
  ];
}

export async function createDevice(accountId: string): Promise<StoredDevice> {
  try {
    return await createDeviceInner(accountId);
  } catch (cause) {
    throw deviceKeySetupError(cause);
  }
}

async function createDeviceInner(accountId: string): Promise<StoredDevice> {
  const suite = await loadDeviceSuite();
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
  return {
    suite,
    privatePackage: generated.privatePackage,
    material: {
      network: "mainnet",
      account: accountId,
      deviceId,
      identity,
      publicPackage: generated.publicPackage,
    },
  };
}

export const DEVICE_LOAD_ERROR_MESSAGE = "Couldn't unlock this device's keys. Try again.";

/** A stored device could not be loaded or saved. Never treat this as an empty store. */
export class DeviceLoadError extends Error {
  constructor(cause?: unknown) {
    super(DEVICE_LOAD_ERROR_MESSAGE, cause === undefined ? undefined : { cause });
    this.name = "DeviceLoadError";
  }
}

function deviceLoadError(cause?: unknown): DeviceLoadError {
  if (cause instanceof DeviceLoadError) return cause;
  if (import.meta.env.DEV) console.error("[gram] device key storage failed", cause ?? "");
  return new DeviceLoadError(cause);
}

async function hasStoredDevice(store: DeviceKeyStore): Promise<boolean> {
  if (store.hasBytes) return store.hasBytes(DEVICE_KEY);
  return (await store.get(DEVICE_KEY)) !== undefined;
}

const saveQueues = new WeakMap<KeyStore, Promise<void>>();

interface SaveDeviceOptions {
  replace?: boolean;
  repairWrappingKey?: boolean;
  beforeSave?: () => void;
  /** Replace only if the stored record is still this snapshot. */
  expected?: { value: unknown };
  clearConversations?: { accountId: string; generation: Uint8Array };
}

export async function readDeviceRecord(store: DeviceKeyStore): Promise<unknown> {
  return store.readRawBytes ? store.readRawBytes(DEVICE_KEY) : store.get(DEVICE_KEY);
}

/** Never replaces an existing record unless the caller explicitly replaces it. */
export async function saveDevice(
  store: KeyStore,
  device: StoredDevice,
  options?: SaveDeviceOptions,
): Promise<void> {
  const previous = saveQueues.get(store) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => saveDeviceInner(store, device, options?.replace === true, options));
  saveQueues.set(store, run);
  try {
    await run;
  } finally {
    if (saveQueues.get(store) === run) saveQueues.delete(store);
  }
  rememberLocalDevice(device.material.account, device.material.deviceId);
}

async function saveDeviceInner(
  store: DeviceKeyStore,
  device: StoredDevice,
  replace: boolean,
  options?: SaveDeviceOptions,
): Promise<void> {
  if (!replace) {
    let exists: boolean;
    try {
      exists = await hasStoredDevice(store);
    } catch (cause) {
      throw deviceLoadError(cause);
    }
    if (exists) throw deviceLoadError();
  }
  options?.beforeSave?.();
  let replacementWrapping: CryptoKey | null = null;
  if (replace && options?.repairWrappingKey) {
    const existing = await store.getKey(WRAP_KEY);
    if (
      !existing ||
      existing.algorithm.name !== "AES-GCM" ||
      !existing.usages.includes("encrypt") ||
      !existing.usages.includes("decrypt")
    ) {
      if (options.expected && store.compareAndSwapBytes) {
        replacementWrapping = await crypto.subtle.generateKey(
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"],
        );
      } else {
        if (
          options.expected &&
          !sameDeviceBytes(await readDeviceRecord(store), options.expected.value)
        ) {
          throw new Error("The stored device changed. Try again before resetting it.");
        }
        await store.del(WRAP_KEY);
      }
    }
  }
  const key = replacementWrapping ?? (await wrappingKey(store));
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
  options?.beforeSave?.();
  if (replace && options?.expected) {
    let swapped: boolean;
    if (store.compareAndSwapBytes) {
      swapped = await store.compareAndSwapBytes(
        DEVICE_KEY,
        options.expected.value,
        wrapped,
        replacementWrapping ? { key: WRAP_KEY, value: replacementWrapping } : undefined,
        ...(options.clearConversations ? [options.clearConversations] : []),
      );
    } else {
      const current = await readDeviceRecord(store);
      options.beforeSave?.();
      swapped = sameDeviceBytes(current, options.expected.value);
      if (swapped) await store.put(DEVICE_KEY, wrapped);
    }
    if (!swapped) throw new Error("The stored device changed. Try again before resetting it.");
  } else if (replace) {
    await store.put(DEVICE_KEY, wrapped);
  } else if (store.addBytes) {
    if (!(await store.addBytes(DEVICE_KEY, wrapped))) throw deviceLoadError();
  } else {
    if (await hasStoredDevice(store)) throw deviceLoadError();
    await store.put(DEVICE_KEY, wrapped);
  }
}

export async function loadDevice(store: DeviceKeyStore, accountId: string): Promise<StoredDevice | null> {
  try {
    const key = await store.getKey(WRAP_KEY);
    const wrapped = await store.get(DEVICE_KEY);
    if (!wrapped && !(await hasStoredDevice(store))) return null;
    if (!key || !wrapped || wrapped[0] !== VERSION || wrapped.length <= 13) {
      throw new Error("stored device key cannot be read");
    }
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
    let privatePackage: PrivateKeyPackage | undefined;
    let previousPackages: StoredKeyPackage[] | undefined;
    if (plain[0] === VERSION) {
      privatePackage = decode(privateKeyPackageDecoder, plain.subarray(5 + publicLen));
    } else if (plain[0] === VERSION_WITH_PREVIOUS) {
      const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
      let offset = 5 + publicLen;
      const privateLen = view.getUint32(offset);
      offset += 4;
      privatePackage = decode(privateKeyPackageDecoder, plain.subarray(offset, offset + privateLen));
      offset += privateLen;
      const count = plain[offset] ?? 0;
      offset += 1;
      previousPackages = [];
      for (let i = 0; i < count; i += 1) {
        const prevPublicLen = view.getUint32(offset);
        offset += 4;
        const prevPublic = decodeKeyPackageBytes(plain.subarray(offset, offset + prevPublicLen));
        offset += prevPublicLen;
        const prevPrivateLen = view.getUint32(offset);
        offset += 4;
        const prevPrivate = decode(privateKeyPackageDecoder, plain.subarray(offset, offset + prevPrivateLen));
        offset += prevPrivateLen;
        if (!prevPrivate) throw new Error("stored device key did not decode");
        previousPackages.push({ publicPackage: prevPublic, privatePackage: prevPrivate });
      }
    } else {
      throw new Error("stored device key cannot be read");
    }
    if (!privatePackage) throw new Error("stored device key did not decode");
    const deviceId = deriveDeviceId(publicPackage.leafNode.signaturePublicKey);
    return {
      suite: await loadDeviceSuite(),
      privatePackage,
      previousPackages,
      material: {
        network: "mainnet",
        account: accountId,
        deviceId,
        identity: deviceIdentity("mainnet", accountId, deviceId),
        publicPackage,
      },
    };
  } catch (cause) {
    throw deviceLoadError(cause);
  }
}

export function signingKeyHex(material: DeviceMaterial): string {
  return bytesToHex(material.publicPackage.leafNode.signaturePublicKey);
}

export function devicePkB64(device: StoredDevice): string {
  return encodeBase64Url(device.material.publicPackage.leafNode.signaturePublicKey);
}

export async function signDeviceAuth(device: StoredDevice, text: string): Promise<string> {
  const signature = await device.suite.signature.sign(
    device.privatePackage.signaturePrivateKey,
    new TextEncoder().encode(text),
  );
  return encodeBase64Url(signature);
}

