import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { decodeBase64Url } from "@gram/protocol";
import { hexToBytes, verifyEd25519Strict } from "./curves.js";

export interface AccountPublicKey {
  type: "ed25519" | "ecdsa";
  publicKeyHex: string;
}

const encoder = new TextEncoder();
const MAX_SIG_PAIRS = 16;
const MAX_SIG_MAP_B64_LEN = 4096;

interface ParsedSigPair {
  prefix: Uint8Array;
  signature: Uint8Array;
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos]!;
    pos += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
    if (shift > 35) return null;
  }
  return null;
}

function parseSigPair(bytes: Uint8Array): ParsedSigPair | null {
  let pos = 0;
  let prefix: Uint8Array | null = null;
  let signature: Uint8Array | null = null;
  while (pos < bytes.length) {
    const tag = readVarint(bytes, pos);
    if (!tag) return null;
    pos = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 0x07;
    if (wire !== 2) return null;
    const len = readVarint(bytes, pos);
    if (!len || len.next + len.value > bytes.length) return null;
    const slice = bytes.subarray(len.next, len.next + len.value);
    pos = len.next + len.value;
    if (field === 1) {
      prefix = slice;
    } else if (field === 3 || field === 6) {
      signature = slice;
    }
  }
  if (!prefix || prefix.length === 0 || !signature || signature.length === 0) return null;
  return { prefix, signature };
}

function parseSignatureMap(bytes: Uint8Array): ParsedSigPair[] | null {
  let pos = 0;
  const pairs: ParsedSigPair[] = [];
  while (pos < bytes.length) {
    const tag = readVarint(bytes, pos);
    if (!tag) return null;
    pos = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 0x07;
    if (field !== 1 || wire !== 2) return null;
    const len = readVarint(bytes, pos);
    if (!len || len.next + len.value > bytes.length) return null;
    if (pairs.length >= MAX_SIG_PAIRS) return null;
    const pair = parseSigPair(bytes.subarray(len.next, len.next + len.value));
    if (!pair) return null;
    pairs.push(pair);
    pos = len.next + len.value;
  }
  return pairs.length > 0 ? pairs : null;
}

function prefixMatches(fullKey: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length === 0 || prefix.length > fullKey.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (fullKey[i] !== prefix[i]) return false;
  }
  return true;
}

export function hederaSignedMessageBytes(text: string): Uint8Array {
  const body = encoder.encode(text);
  const header = encoder.encode(`\x19Hedera Signed Message:\n${body.byteLength}`);
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header, 0);
  out.set(body, header.byteLength);
  return out;
}

export function verifyHederaSignedMessage(input: {
  text: string;
  signatureMapB64url: string;
  key: AccountPublicKey;
}): boolean {
  if (input.signatureMapB64url.length > MAX_SIG_MAP_B64_LEN) return false;
  const rawMap = decodeBase64Url(input.signatureMapB64url);
  if (!rawMap) return false;
  const pairs = parseSignatureMap(rawMap);
  if (!pairs) return false;
  const keyBytes = hexToBytes(input.key.publicKeyHex);
  if (!keyBytes) return false;

  const prefixed = hederaSignedMessageBytes(input.text);
  const ecdsaHash = input.key.type === "ecdsa" ? keccak_256(prefixed) : null;

  for (const pair of pairs) {
    if (!prefixMatches(keyBytes, pair.prefix)) continue;
    if (input.key.type === "ed25519") {
      if (verifyEd25519Strict(keyBytes, prefixed, pair.signature)) return true;
    } else if (ecdsaHash && pair.signature.length === 64) {
      try {
        if (secp256k1.verify(pair.signature, ecdsaHash, keyBytes, { prehash: false, lowS: false })) {
          return true;
        }
      } catch {
        // try next matching pair
      }
    }
  }
  return false;
}
