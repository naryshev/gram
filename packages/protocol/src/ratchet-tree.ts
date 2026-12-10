import { decodeBase64Url } from "./b64url.js";
import {
  copyBytes,
  decodeUtf8,
  encodeUtf8,
  isBlobIdString,
  readU32be,
  writeU32be,
} from "./bytes.js";
import { ProtocolError } from "./errors.js";
import type { Bytes } from "./types.js";
import { MAX_BLOB_MLS } from "./types.js";

/** `0x01 ‖ sha256[32] ‖ u32be size ‖ blobId[22]`. §6.1, spec v0.3.3. */
export const RATCHET_TREE_REFERENCE_BYTES = 59;

export type RatchetTreeField =
  | { form: "reference"; sha256: Bytes; size: number; blobId: string }
  | { form: "tls" }
  | { form: "invalid" };

/**
 * By-reference only for the exact 59-byte form with `size` ≥ 1, `size` ≤ 8 MB,
 * and a canonical 22-character blob id. The same shape with `size` > 8 MB is
 * `invalid` and the caller rejects it. Every other byte string is inline TLS.
 */
export function classifyRatchetTree(bytes: Bytes): RatchetTreeField | null {
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.length === RATCHET_TREE_REFERENCE_BYTES && bytes[0] === 0x01) {
    const size = readU32be(bytes, 33);
    const blobId = decodeUtf8(bytes.subarray(37));
    if (size !== null && size >= 1 && blobId !== null && isCanonicalBlobId(blobId)) {
      const sha256 = copyBytes(bytes, 1, 33);
      if (size > MAX_BLOB_MLS) return { form: "invalid" };
      return { form: "reference", sha256, size, blobId };
    }
  }
  return { form: "tls" };
}

export function encodeRatchetTreeReference(pointer: {
  sha256: Bytes;
  size: number;
  blobId: string;
}): Bytes {
  if (!(pointer.sha256 instanceof Uint8Array) || pointer.sha256.length !== 32) {
    throw new ProtocolError("malformed", "ratchet-tree sha256 must be 32 bytes");
  }
  if (!Number.isSafeInteger(pointer.size) || pointer.size < 1 || pointer.size > 0xffffffff) {
    throw new ProtocolError("malformed", "ratchet-tree reference size must be a u32 >= 1");
  }
  if (!isCanonicalBlobId(pointer.blobId)) {
    throw new ProtocolError(
      "malformed",
      "ratchet-tree blobId must be 22 unpadded base64url characters",
    );
  }
  const blobId = encodeUtf8(pointer.blobId);
  const out = new Uint8Array(RATCHET_TREE_REFERENCE_BYTES);
  out[0] = 0x01;
  out.set(pointer.sha256, 1);
  writeU32be(out, 33, pointer.size);
  out.set(blobId, 37);
  return out;
}

function isCanonicalBlobId(blobId: string): boolean {
  if (!isBlobIdString(blobId)) return false;
  const raw = decodeBase64Url(blobId);
  return raw !== null && raw.length === 16;
}
