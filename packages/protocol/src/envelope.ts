import { copyBytes } from "./bytes.js";
import { ProtocolError } from "./errors.js";
import { isEnvelopeKind, isOffchainKind } from "./kind.js";
import { assertOffchainBody, decodeOffchainPointer, maxOffchainBlobSize } from "./offchain.js";
import type { Bytes, Envelope } from "./types.js";
import { ENVELOPE_VERSION, FLAG_OFFCHAIN_BODY, MAX_ENVELOPE_BYTES } from "./types.js";

/**
 * Binary envelope framing from §6.1. The body is opaque except when
 * `OFFCHAIN_BODY` is set, in which case it must be `sha256[32] ‖ size u32 ‖ blobId`.
 * MLS bytes and JSON bodies are validated by the kind-specific decoders.
 * Returns null for unknown `ver` / `kind`, non-zero reserved, unknown flag bits,
 * truncated pointers, oversize envelopes, and oversize declared blob lengths.
 * Never throws.
 */
export function decodeEnvelope(bytes: Bytes): Envelope | null {
  try {
    if (!(bytes instanceof Uint8Array)) return null;
    if (bytes.length < 4 || bytes.length > MAX_ENVELOPE_BYTES) return null;
    const ver = bytes[0];
    const kindByte = bytes[1];
    const flags = bytes[2];
    const reserved = bytes[3];
    if (
      ver === undefined ||
      kindByte === undefined ||
      flags === undefined ||
      reserved === undefined
    ) {
      return null;
    }
    if (ver !== ENVELOPE_VERSION || reserved !== 0x00) return null;
    if (!isEnvelopeKind(kindByte)) return null;
    if ((flags & ~FLAG_OFFCHAIN_BODY) !== 0) return null;
    const offchain = (flags & FLAG_OFFCHAIN_BODY) === FLAG_OFFCHAIN_BODY;
    const body = copyBytes(bytes, 4);
    if (offchain) {
      if (!isOffchainKind(kindByte)) return null;
      const pointer = decodeOffchainPointer(body);
      if (!pointer || pointer.size > maxOffchainBlobSize(kindByte)) return null;
    } else if (body.length === 0) {
      return null;
    }
    return { ver: ENVELOPE_VERSION, kind: kindByte, offchain, body };
  } catch {
    return null;
  }
}

/** Inverse of {@link decodeEnvelope}. Throws {@link ProtocolError} on input that would not decode. */
export function encodeEnvelope(envelope: Envelope): Bytes {
  if (envelope.ver !== ENVELOPE_VERSION) {
    throw new ProtocolError("malformed", "envelope ver must be 1");
  }
  if (!isEnvelopeKind(envelope.kind)) {
    throw new ProtocolError("malformed", "unknown envelope kind");
  }
  if (!(envelope.body instanceof Uint8Array)) {
    throw new ProtocolError("malformed", "envelope body must be bytes");
  }
  if (envelope.offchain) {
    if (!isOffchainKind(envelope.kind)) {
      throw new ProtocolError("malformed", "KEY_BINDING and KEY_REVOKE are inline-only");
    }
    assertOffchainBody(envelope.kind, envelope.body);
  } else if (envelope.body.length === 0) {
    throw new ProtocolError("malformed", "inline body must be non-empty");
  }
  const total = 4 + envelope.body.length;
  if (total > MAX_ENVELOPE_BYTES) {
    throw new ProtocolError("oversize", "envelope exceeds 6144 bytes (6 HCS chunks)");
  }
  const out = new Uint8Array(total);
  out[0] = ENVELOPE_VERSION;
  out[1] = envelope.kind;
  out[2] = envelope.offchain ? FLAG_OFFCHAIN_BODY : 0x00;
  out[3] = 0x00;
  out.set(envelope.body, 4);
  return out;
}
