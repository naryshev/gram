import {
  decodeUtf8,
  encodeUtf8,
  isBlobIdBytes,
  isBlobIdString,
  readU32be,
  writeU32be,
} from "./bytes.js";
import { ProtocolError } from "./errors.js";
import { isEnvelopeKind } from "./kind.js";
import type { Bytes, EnvelopeKind, OffchainPointer } from "./types.js";
import { MAX_BLOB_BODY, MAX_BLOB_MLS, EnvelopeKind as Kinds } from "./types.js";

/** Structural pointer decode. Kind-specific size caps are applied by the envelope codec. */
export function decodeOffchainPointer(body: Bytes): OffchainPointer | null {
  if (!(body instanceof Uint8Array) || body.length < 32 + 4 + 1) return null;
  const sha256 = body.slice(0, 32);
  const size = readU32be(body, 32);
  if (size === null || size < 1) return null;
  const blobBytes = body.subarray(36);
  if (!isBlobIdBytes(blobBytes)) return null;
  const blobId = decodeUtf8(blobBytes);
  if (blobId === null || !isBlobIdString(blobId)) return null;
  return { sha256, size, blobId };
}

export function encodeOffchainPointer(pointer: OffchainPointer): Bytes {
  if (!(pointer.sha256 instanceof Uint8Array) || pointer.sha256.length !== 32) {
    throw new ProtocolError("malformed", "off-chain sha256 must be 32 bytes");
  }
  if (!Number.isSafeInteger(pointer.size) || pointer.size < 1 || pointer.size > 0xffffffff) {
    throw new ProtocolError("malformed", "off-chain size must be a u32 >= 1");
  }
  if (!isBlobIdString(pointer.blobId)) {
    throw new ProtocolError("malformed", "blobId must be non-empty printable ASCII without spaces");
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
 * control blobs (8 MB). KEY_BINDING and KEY_REVOKE have no named blob purpose in
 * §10.5; they use the smaller cap. See the PR open questions.
 */
export function maxOffchainBlobSize(kind: EnvelopeKind): number {
  switch (kind) {
    case Kinds.MLS_APP:
    case Kinds.KEY_BINDING:
    case Kinds.KEY_REVOKE:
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

export function assertOffchainBody(kind: EnvelopeKind, body: Bytes): void {
  if (!isEnvelopeKind(kind)) {
    throw new ProtocolError("malformed", "unknown envelope kind");
  }
  const pointer = decodeOffchainPointer(body);
  if (!pointer) {
    throw new ProtocolError("malformed", "off-chain body is not a sha256‖size‖blobId pointer");
  }
  if (pointer.size > maxOffchainBlobSize(kind)) {
    throw new ProtocolError("oversize", "off-chain blob exceeds the cap for this envelope kind");
  }
}
