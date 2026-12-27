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
const VERSION = 0x01;
const AAD = new TextEncoder().encode("gram/device-key/v1");

export interface StoredDevice {
  material: DeviceMaterial;
  privatePackage: PrivateKeyPackage;
  suite: CiphersuiteImpl;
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
    return {
      suite: await loadSuite(),
      privatePackage,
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
  const signature = await device.suite.signature.sign(
    device.privatePackage.signaturePrivateKey,
    new TextEncoder().encode(text),
  );
  return encodeBase64Url(signature);
}

export async function mintKeyPackages(device: StoredDevice, count: number): Promise<Uint8Array[]> {
  const capabilities = defaultCapabilities();
  const packages: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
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
      signatureKeyPair: {
        signKey: device.privatePackage.signaturePrivateKey,
        publicKey: device.material.publicPackage.leafNode.signaturePublicKey,
      },
    });
    packages.push(
      encode(mlsMessageEncoder, {
        wireformat: wireformats.mls_key_package,
        version: protocolVersions.mls10,
        keyPackage: generated.publicPackage,
      }),
    );
  }
  return packages;
}
