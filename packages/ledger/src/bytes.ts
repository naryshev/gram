import type { Bytes } from "@gram/protocol";

export function copyBytes(input: Uint8Array, start = 0, end = input.length): Uint8Array {
  return new Uint8Array(Uint8Array.prototype.slice.call(input, start, end) as Uint8Array);
}

export function concatBytes(parts: readonly Bytes[]): Bytes {
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const B64_LOOKUP = new Int16Array(128);
for (let i = 0; i < B64_LOOKUP.length; i++) B64_LOOKUP[i] = -1;
for (let i = 0; i < B64.length; i++) {
  B64_LOOKUP[B64.charCodeAt(i)] = i;
}

/** Standard padded base64, as returned by the mirror node `message` field. */
export function encodeBase64(bytes: Bytes): string {
  let out = "";
  let i = 0;
  while (i + 3 <= bytes.length) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(n >> 18) & 63];
    out += B64[(n >> 12) & 63];
    out += B64[(n >> 6) & 63];
    out += B64[n & 63];
    i += 3;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const b0 = bytes[i] ?? 0;
    const n = b0 << 16;
    out += B64[(n >> 18) & 63];
    out += B64[(n >> 12) & 63];
    out += "==";
  } else if (rem === 2) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const n = (b0 << 16) | (b1 << 8);
    out += B64[(n >> 18) & 63];
    out += B64[(n >> 12) & 63];
    out += B64[(n >> 6) & 63];
    out += "=";
  }
  return out;
}

export function decodeBase64(value: string): Bytes | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array();
  if (cleaned.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((cleaned.length / 4) * 3 - padding);
  let offset = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = B64_LOOKUP[cleaned.charCodeAt(i)] ?? -1;
    const c1 = B64_LOOKUP[cleaned.charCodeAt(i + 1)] ?? -1;
    const c2 = cleaned.charCodeAt(i + 2) === 61 ? 0 : (B64_LOOKUP[cleaned.charCodeAt(i + 2)] ?? -1);
    const c3 = cleaned.charCodeAt(i + 3) === 61 ? 0 : (B64_LOOKUP[cleaned.charCodeAt(i + 3)] ?? -1);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (offset < out.length) out[offset++] = (n >> 16) & 0xff;
    if (offset < out.length) out[offset++] = (n >> 8) & 0xff;
    if (offset < out.length) out[offset++] = n & 0xff;
  }
  return out;
}

export function compareConsensusTimestamp(left: string, right: string): number {
  const [ls, ln = "0"] = left.split(".");
  const [rs, rn = "0"] = right.split(".");
  const seconds = BigInt(ls ?? "0") - BigInt(rs ?? "0");
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const nanos = ln.padStart(9, "0");
  const other = rn.padStart(9, "0");
  if (nanos < other) return -1;
  if (nanos > other) return 1;
  return 0;
}
