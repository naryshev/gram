import type { Bytes } from "./types.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const LOOKUP = new Int16Array(128);
for (let i = 0; i < LOOKUP.length; i++) LOOKUP[i] = -1;
for (let i = 0; i < ALPHABET.length; i++) {
  LOOKUP[ALPHABET.charCodeAt(i)] = i;
}

function alphabetValue(code: number): number | null {
  if (code < 0 || code >= 128) return null;
  const value = LOOKUP[code];
  if (value === undefined || value < 0) return null;
  return value;
}

/** Unpadded base64url. Empty input encodes to `""`, which {@link decodeBase64Url} rejects. */
export function encodeBase64Url(bytes: Bytes): string {
  let out = "";
  let i = 0;
  while (i + 3 <= bytes.length) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    if (b0 === undefined || b1 === undefined || b2 === undefined) {
      throw new Error("encodeBase64Url: short read");
    }
    const n = (b0 << 16) | (b1 << 8) | b2;
    const c0 = ALPHABET[(n >> 18) & 63];
    const c1 = ALPHABET[(n >> 12) & 63];
    const c2 = ALPHABET[(n >> 6) & 63];
    const c3 = ALPHABET[n & 63];
    if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
      throw new Error("encodeBase64Url: alphabet");
    }
    out += c0 + c1 + c2 + c3;
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const b0 = bytes[i];
    if (b0 === undefined) throw new Error("encodeBase64Url: short read");
    const n = b0 << 16;
    const c0 = ALPHABET[(n >> 18) & 63];
    const c1 = ALPHABET[(n >> 12) & 63];
    if (c0 === undefined || c1 === undefined) throw new Error("encodeBase64Url: alphabet");
    out += c0 + c1;
  } else if (rem === 2) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    if (b0 === undefined || b1 === undefined) throw new Error("encodeBase64Url: short read");
    const n = (b0 << 16) | (b1 << 8);
    const c0 = ALPHABET[(n >> 18) & 63];
    const c1 = ALPHABET[(n >> 12) & 63];
    const c2 = ALPHABET[(n >> 6) & 63];
    if (c0 === undefined || c1 === undefined || c2 === undefined) {
      throw new Error("encodeBase64Url: alphabet");
    }
    out += c0 + c1 + c2;
  }
  return out;
}

/**
 * Unpadded base64url. Empty input round-trips to an empty byte string.
 * Returns null for `=`, `+`, `/`, other alphabets, and a length mod 4 of 1.
 * Does not apply the signature-field hex rejection; use {@link decodeSignatureBase64Url} for `sig`.
 */
export function decodeBase64Url(s: string): Bytes | null {
  if (typeof s !== "string" || s.length % 4 === 1) return null;
  if (s.length === 0) return new Uint8Array();
  for (let i = 0; i < s.length; i++) {
    if (alphabetValue(s.charCodeAt(i)) === null) return null;
  }
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  let i = 0;
  while (i + 4 <= s.length) {
    const a = alphabetValue(s.charCodeAt(i));
    const b = alphabetValue(s.charCodeAt(i + 1));
    const c = alphabetValue(s.charCodeAt(i + 2));
    const d = alphabetValue(s.charCodeAt(i + 3));
    if (a === null || b === null || c === null || d === null) return null;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = (n >> 16) & 0xff;
    out[o++] = (n >> 8) & 0xff;
    out[o++] = n & 0xff;
    i += 4;
  }
  const rem = s.length - i;
  if (rem === 2) {
    const a = alphabetValue(s.charCodeAt(i));
    const b = alphabetValue(s.charCodeAt(i + 1));
    if (a === null || b === null) return null;
    out[o++] = (a << 2) | (b >> 4);
  } else if (rem === 3) {
    const a = alphabetValue(s.charCodeAt(i));
    const b = alphabetValue(s.charCodeAt(i + 1));
    const c = alphabetValue(s.charCodeAt(i + 2));
    if (a === null || b === null || c === null) return null;
    out[o++] = (a << 2) | (b >> 4);
    out[o++] = ((b & 0x0f) << 4) | (c >> 2);
  }
  if (o !== out.length) return null;
  if (encodeBase64Url(out) !== s) return null;
  return out;
}

/**
 * Signature-field decoder (§6). Same as {@link decodeBase64Url}, except the empty
 * string is null, and even-length strings whose alphabet is only hex
 * (`0-9`, `a-f`, `A-F`) are rejected. That is the wallet hex form. Ed25519
 * signatures encode to 86 characters (odd), so they are not rejected by the length check.
 */
export function decodeSignatureBase64Url(s: string): Bytes | null {
  if (typeof s !== "string" || s.length === 0) return null;
  if (s.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(s)) return null;
  return decodeBase64Url(s);
}
