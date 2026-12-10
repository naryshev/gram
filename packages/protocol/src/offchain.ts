import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64Url } from "./b64url.js";
import {
  copyBytes,
  decodeUtf8,
  encodeUtf8,
  isBlobIdBytes,
  isBlobIdString,
  readU32be,
  writeU32be,
} from "./bytes.js";
import { ProtocolError } from "./errors.js";
import { isOffchainKind } from "./kind.js";
import type { Bytes, OffchainKind, OffchainPointer } from "./types.js";
import { MAX_BLOB_BODY, MAX_BLOB_MLS, EnvelopeKind as Kinds } from "./types.js";

/** Structural pointer decode. Kind-specific size caps are applied by the envelope codec. */
export function decodeOffchainPointer(body: Bytes): OffchainPointer | null {
  if (!(body instanceof Uint8Array) || body.length < 32 + 4 + 1) return null;
  const digest = copyBytes(body, 0, 32);
  const size = readU32be(body, 32);
  if (size === null || size < 1) return null;
  const blobBytes = body.subarray(36);
  if (!isBlobIdBytes(blobBytes)) return null;
  const blobId = decodeUtf8(blobBytes);
  if (blobId === null || !isCanonicalBlobId(blobId)) return null;
  return { sha256: digest, size, blobId };
}

export function encodeOffchainPointer(pointer: OffchainPointer): Bytes {
  if (!(pointer.sha256 instanceof Uint8Array) || pointer.sha256.length !== 32) {
    throw new ProtocolError("malformed", "off-chain sha256 must be 32 bytes");
  }
  if (!Number.isSafeInteger(pointer.size) || pointer.size < 1 || pointer.size > 0xffffffff) {
    throw new ProtocolError("malformed", "off-chain size must be a u32 >= 1");
  }
  if (!isCanonicalBlobId(pointer.blobId)) {
    throw new ProtocolError("malformed", "blobId must be 22 characters of unpadded base64url");
  }
  const blobId = encodeUtf8(pointer.blobId);
  if (blobId.length !== pointer.blobId.length) {
    throw new ProtocolError("malformed", "blobId must be ASCII");
  }
  const out = new Uint8Array(36 + blobId.length);
  out.set(pointer.sha256, 0);
  writeU32be(out, 32, pointer.size);
  out.set(blobId, 36);
  return out;
}

/**
 * MLS_APP is message-body overflow (256 KB). MLS_COMMIT and MLS_WELCOME are MLS
 * control blobs (8 MB). KEY_BINDING and KEY_REVOKE are inline-only and are not
 * accepted here.
 */
export function maxOffchainBlobSize(kind: OffchainKind): number {
  switch (kind) {
    case Kinds.MLS_APP:
      return MAX_BLOB_BODY;
    case Kinds.MLS_COMMIT:
    case Kinds.MLS_WELCOME:
      return MAX_BLOB_MLS;
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

export function assertOffchainBody(kind: OffchainKind, body: Bytes): void {
  if (!isOffchainKind(kind)) {
    throw new ProtocolError("malformed", "this envelope kind cannot be off-chain");
  }
  const pointer = decodeOffchainPointer(body);
  if (!pointer) {
    throw new ProtocolError("malformed", "off-chain body is not a sha256‖size‖blobId pointer");
  }
  if (pointer.size > maxOffchainBlobSize(kind)) {
    throw new ProtocolError("oversize", "off-chain blob exceeds the cap for this envelope kind");
  }
}

/** `len(blob) == pointer.size` and `SHA-256(blob) == pointer.sha256`. */
export function verifyOffchainBlob(blob: Bytes, pointer: OffchainPointer): boolean {
  if (!(blob instanceof Uint8Array) || pointer.sha256.length !== 32) return false;
  if (blob.length !== pointer.size) return false;
  const digest = sha256(blob);
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    const got = digest[i];
    const want = pointer.sha256[i];
    if (got === undefined || want === undefined) return false;
    diff |= got ^ want;
  }
  return diff === 0;
}

function isCanonicalBlobId(blobId: string): boolean {
  if (!isBlobIdString(blobId)) return false;
  const raw = decodeBase64Url(blobId);
  return raw !== null && raw.length === 16;
}
