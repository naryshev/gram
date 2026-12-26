import type { Bytes } from "./types.js";

/**
 * Copy bytes out of the input. `Uint8Array.prototype.slice` is required because a
 * Node Buffer's own `slice` shares the pool. The outer `Uint8Array` constructor
 * drops Buffer's species so the result is not itself a Buffer.
 */
export function copyBytes(input: Uint8Array, start = 0, end = input.length): Uint8Array {
  return new Uint8Array(Uint8Array.prototype.slice.call(input, start, end) as Uint8Array);
}

export function readU32be(b: Bytes, offset: number): number | null {
  if (offset < 0 || offset + 4 > b.length) return null;
  const b0 = b[offset];
  const b1 = b[offset + 1];
  const b2 = b[offset + 2];
  const b3 = b[offset + 3];
  if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) return null;
  return b0 * 0x1000000 + b1 * 0x10000 + b2 * 0x100 + b3;
}

export function writeU32be(b: Bytes, offset: number, value: number): void {
  b[offset] = (value >>> 24) & 0xff;
  b[offset + 1] = (value >>> 16) & 0xff;
  b[offset + 2] = (value >>> 8) & 0xff;
  b[offset + 3] = value & 0xff;
}

const HEX = "0123456789abcdef";

export function bytesToHex(bytes: Bytes): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === undefined) throw new Error("bytesToHex: short read");
    const hi = HEX[byte >> 4];
    const lo = HEX[byte & 0x0f];
    if (hi === undefined || lo === undefined) throw new Error("bytesToHex: bad byte");
    out += hi;
    out += lo;
  }
  return out;
}

/** Lowercase hex only. Empty or odd-length input returns null. */
export function hexToBytes(hex: string): Bytes | null {
  if (hex.length === 0 || hex.length % 2 !== 0) return null;
  if (!/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isInteger(byte)) return null;
    out[i] = byte;
  }
  return out;
}

export function encodeUtf8(s: string): Bytes {
  return new TextEncoder().encode(s);
}

export function decodeUtf8(bytes: Bytes): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** ASCII bytes of a 22-character unpadded-base64url blob id. */
export function isBlobIdBytes(bytes: Bytes): boolean {
  if (bytes.length !== 22) return false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === undefined) return false;
    const ok =
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x2d ||
      byte === 0x5f;
    if (!ok) return false;
  }
  return true;
}

/** 22 unpadded-base64url characters: a 128-bit id. Alphabet check only; callers also decode. */
export function isBlobIdString(s: string): boolean {
  return s.length === 22 && /^[A-Za-z0-9_-]+$/.test(s);
}

/** Newline or printable ASCII (0x20–0x7E). Rejects CR, tab, and non-ASCII. */
export function isBindingAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x0a) continue;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

const INT64_MAX = 9223372036854775807n;

/**
 * `shard.realm.num`, no leading zeros, each component a signed int64.
 * Length is checked before `BigInt` so a huge digit string is rejected
 * without being converted. int64 max is 19 digits.
 */
export function isHederaId(s: string): boolean {
  const parts = s.split(".");
  if (parts.length !== 3) return false;
  return parts.every((part) => {
    if (part.length === 0 || part.length > 19) return false;
    if (!/^(0|[1-9][0-9]*)$/.test(part)) return false;
    return BigInt(part) <= INT64_MAX;
  });
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

/** Second-precision UTC. Rejects fractional seconds and numeric offsets. */
export function parseTimestampMs(s: string): number | null {
  const match = TIMESTAMP.exec(s);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second)
  ) {
    return null;
  }
  if (month < 1 || month > 12) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}
