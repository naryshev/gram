import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { encodeBase64Url } from "@gram/protocol";

const encoder = new TextEncoder();

const SMALL_ORDER_ED25519_HEX = new Set<string>([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
]);

const LOW_ORDER_X25519_HEX = new Set<string>([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isUsableEd25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  if (SMALL_ORDER_ED25519_HEX.has(bytesToHex(key))) return false;
  try {
    const point = ed25519.Point.fromBytes(key);
    if (point.isSmallOrder()) return false;
    return bytesToHex(point.toBytes()) === bytesToHex(key);
  } catch {
    return false;
  }
}

export function verifyEd25519Strict(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  if (!isUsableEd25519Key(publicKey)) return false;
  try {
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

export function isUsableX25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  const masked = new Uint8Array(key);
  masked[31] = masked[31]! & 0x7f;
  if (LOW_ORDER_X25519_HEX.has(bytesToHex(masked))) return false;
  return !LOW_ORDER_X25519_HEX.has(bytesToHex(key));
}

export function deriveSigningKeyId(ed25519PublicKey: Uint8Array): string {
  if (ed25519PublicKey.length !== 32) {
    throw new Error("ed25519 public key must be 32 bytes");
  }
  return encodeBase64Url(sha256(ed25519PublicKey).subarray(0, 16));
}

export function buildNotifyDeviceKeyMessage(input: {
  account: string;
  deviceId: string;
  publicKey: string;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      "gram/notify/device-key/v1",
      "hedera:mainnet",
      input.account,
      input.deviceId,
      input.publicKey,
    ]),
  );
}

export function buildDappRegistrationKeyProofMessage(registrationText: string): Uint8Array {
  return encoder.encode(`gram/notify/register-key/v1\n${registrationText}`);
}
