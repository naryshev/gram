import { PublicKey } from "@hiero-ledger/sdk";
import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeSignatureBase64Url } from "@gram/protocol";
import type { AccountKey } from "@gram/ledger";

export const MAX_SIGNATURE_PAIRS = 16;
export const MAX_SIGNATURE_LENGTH = 4096;

/** A 32-byte Ed25519 point that decodes and is not in the small-order torsion subgroup. */
export function isUsableEd25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  try {
    if (ed25519.Point.fromBytes(key, true).isSmallOrder()) return false;
    // Reject non-canonical encodings as well.
    return !ed25519.Point.fromBytes(key).isSmallOrder();
  } catch {
    return false;
  }
}

export function verifyStrictEd25519(key: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  if (signature.length !== 64 || !isUsableEd25519Key(key)) return false;
  try {
    return ed25519.verify(signature, message, key, { zip215: false });
  } catch {
    return false;
  }
}

interface SigPair {
  prefix: Uint8Array;
  signature: Uint8Array;
}

function hederaPrefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < bytes.length && shift <= 28) {
    const byte = bytes[index];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << shift;
    index += 1;
    if ((byte & 0x80) === 0) return { value, next: index };
    shift += 7;
  }
  return null;
}

/** Parses a Hedera SignatureMap into its sigPairs, keeping each pubKeyPrefix. Null when malformed. */
export function signaturePairsFromMap(bytes: Uint8Array): SigPair[] | null {
  const pairs: SigPair[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) return null;
    offset = key.next;
    const field = key.value >> 3;
    const wire = key.value & 7;
    if (field !== 1 || wire !== 2) return null;
    const len = readVarint(bytes, offset);
    if (!len) return null;
    const end = len.next + len.value;
    if (end > bytes.length) return null;
    if (pairs.length >= MAX_SIGNATURE_PAIRS) return null;
    const pair = parsePair(bytes.subarray(len.next, end));
    if (!pair) return null;
    pairs.push(pair);
    offset = end;
  }
  return pairs;
}

function parsePair(bytes: Uint8Array): SigPair | null {
  let prefix: Uint8Array = new Uint8Array(0);
  let signature: Uint8Array | null = null;
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) return null;
    offset = key.next;
    const field = key.value >> 3;
    const wire = key.value & 7;
    if (wire === 2) {
      const len = readVarint(bytes, offset);
      if (!len) return null;
      const end = len.next + len.value;
      if (end > bytes.length) return null;
      const slice = bytes.subarray(len.next, end);
      if (field === 1) prefix = slice;
      else if (field === 3 || field === 6) signature = slice;
      offset = end;
      continue;
    }
    if (wire === 0) {
      const skip = readVarint(bytes, offset);
      if (!skip) return null;
      offset = skip.next;
      continue;
    }
    return null;
  }
  return signature && prefix.length > 0 ? { prefix, signature } : null;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length === 0 || prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

/**
 * Verifies a wallet signature over the Hedera-prefixed text with the account key
 * fetched from Mirror Node. The public key is never taken from the SignatureMap:
 * only sigPairs whose pubKeyPrefix is a prefix of the Mirror Node key are tried.
 * A bare 64-byte signature (no map) is checked against the same key.
 */
export function verifyWalletSigninSignature(input: {
  text: string;
  signatureB64url: string;
  key: AccountKey;
}): boolean {
  if (input.key.type === "UNSUPPORTED") return false;
  if (input.signatureB64url.length > MAX_SIGNATURE_LENGTH) return false;
  const raw = decodeSignatureBase64Url(input.signatureB64url);
  if (!raw || raw.length === 0) return false;
  const keyBytes = Uint8Array.from(Buffer.from(input.key.keyHex, "hex"));
  if (input.key.type === "ED25519" && !isUsableEd25519Key(keyBytes)) return false;
  // A bare signature is exactly 64 bytes (or 65 with a recovery byte). A SignatureMap
  // carrying a 64-byte signature is always longer, so length alone tells them apart.
  // A raw signature can start with any byte, including 0x0a, so never sniff the first byte.
  const candidates: Uint8Array[] = [];
  if (raw.length === 64 || raw.length === 65) {
    candidates.push(raw.length === 65 ? raw.subarray(0, 64) : raw);
  } else {
    const pairs = signaturePairsFromMap(raw);
    if (!pairs) return false;
    for (const pair of pairs) {
      if (startsWith(keyBytes, pair.prefix)) candidates.push(pair.signature);
    }
  }
  if (candidates.length === 0) return false;
  // Pass the prefixed bytes for both key types. The SDK hashes internally for ECDSA
  // secp256k1 (keccak256 of its input); Ed25519 verifies over the bytes directly.
  const message = hederaPrefixed(input.text);
  if (input.key.type === "ED25519") {
    return candidates.some((signature) => verifyStrictEd25519(keyBytes, message, signature));
  }
  let publicKey: PublicKey;
  try {
    publicKey = PublicKey.fromStringECDSA(input.key.keyHex);
  } catch {
    return false;
  }
  for (const signature of candidates) {
    try {
      if (publicKey.verify(message, signature)) return true;
    } catch {
      // Try the next matching pair.
    }
  }
  return false;
}

