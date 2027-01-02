import { NOTIFY_PLAINTEXT_BUCKETS } from "@gram/api-client";
import { NotifyError } from "./errors.js";

const VALID_BUCKETS = new Set<number>(NOTIFY_PLAINTEXT_BUCKETS);

export function padPlaintext(jsonBytes: Uint8Array): Uint8Array {
  const needed = 2 + jsonBytes.length;
  const bucket = NOTIFY_PLAINTEXT_BUCKETS.find((b) => needed <= b);
  if (bucket === undefined) {
    throw new NotifyError("INVALID_CONTENT", "notification payload exceeds maximum padded bucket");
  }
  const out = new Uint8Array(bucket);
  out[0] = (jsonBytes.length >> 8) & 0xff;
  out[1] = jsonBytes.length & 0xff;
  out.set(jsonBytes, 2);
  return out;
}

export function unpadPlaintext(padded: Uint8Array): Uint8Array {
  if (!VALID_BUCKETS.has(padded.length)) {
    throw new NotifyError("DECRYPTION_FAILED", "decrypted plaintext length is not a valid bucket");
  }
  const len = ((padded[0] ?? 0) << 8) | (padded[1] ?? 0);
  if (len === 0 || len > padded.length - 2) {
    throw new NotifyError("DECRYPTION_FAILED", "invalid plaintext length prefix");
  }
  for (let i = 2 + len; i < padded.length; i++) {
    if (padded[i] !== 0) {
      throw new NotifyError("DECRYPTION_FAILED", "nonzero padding byte");
    }
  }
  return padded.subarray(2, 2 + len);
}
