import { copyBytes, decodeUtf8, encodeUtf8, isHederaId, readU32be, writeU32be } from "./bytes.js";
import { ProtocolError } from "./errors.js";
import type { Bytes, WelcomeBody } from "./types.js";
import { MAX_BLOB_MLS } from "./types.js";

/**
 * Kind `0x03` body: `u8 topicLen ‖ topicId ASCII ‖ u32 welcomeLen ‖ MLSMessage ‖ ratchetTree`.
 * Spec v0.3.3: `ratchetTree` is by-reference only for the exact 59-byte form
 * `0x01 ‖ sha256[32] ‖ u32be size ‖ 22-char blobId`. Anything else is inline TLS.
 * The field is one or the other, never both. Call {@link classifyRatchetTree}.
 * The whole body must fit in the 8 MB MLS control cap. It may exceed 6 HCS chunks;
 * the envelope `OFFCHAIN_BODY` flag is what puts it in a blob.
 */
export function decodeWelcomeBody(bytes: Bytes): WelcomeBody | null {
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_BLOB_MLS)
      return null;
    const topicLen = bytes[0];
    if (topicLen === undefined || topicLen === 0) return null;
    const welcomeLenOffset = 1 + topicLen;
    if (welcomeLenOffset + 4 > bytes.length) return null;
    const topicBytes = bytes.subarray(1, welcomeLenOffset);
    const topicId = decodeUtf8(topicBytes);
    if (topicId === null || topicId.length !== topicLen || !isHederaId(topicId)) return null;
    const welcomeLen = readU32be(bytes, welcomeLenOffset);
    if (welcomeLen === null || welcomeLen < 1) return null;
    const welcomeStart = welcomeLenOffset + 4;
    if (welcomeStart + welcomeLen > bytes.length) return null;
    const welcome = copyBytes(bytes, welcomeStart, welcomeStart + welcomeLen);
    const ratchetTree = copyBytes(bytes, welcomeStart + welcomeLen);
    return { topicId, welcome, ratchetTree };
  } catch {
    return null;
  }
}

export function encodeWelcomeBody(body: WelcomeBody): Bytes {
  if (!isHederaId(body.topicId)) {
    throw new ProtocolError("malformed", "welcome topic id must be shard.realm.num");
  }
  const topic = encodeUtf8(body.topicId);
  if (topic.length !== body.topicId.length || topic.length > 255) {
    throw new ProtocolError("malformed", "welcome topic id must fit in one length byte");
  }
  if (!(body.welcome instanceof Uint8Array) || body.welcome.length < 1) {
    throw new ProtocolError("malformed", "welcome MLS message must be non-empty");
  }
  if (!(body.ratchetTree instanceof Uint8Array)) {
    throw new ProtocolError("malformed", "ratchet tree must be bytes");
  }
  if (body.welcome.length > 0xffffffff) {
    throw new ProtocolError("oversize", "welcome message length does not fit in a u32");
  }
  const total = 1 + topic.length + 4 + body.welcome.length + body.ratchetTree.length;
  if (total > MAX_BLOB_MLS) {
    throw new ProtocolError("oversize", "welcome body exceeds the 8 MB MLS control cap");
  }
  const out = new Uint8Array(total);
  out[0] = topic.length;
  out.set(topic, 1);
  writeU32be(out, 1 + topic.length, body.welcome.length);
  out.set(body.welcome, 1 + topic.length + 4);
  out.set(body.ratchetTree, 1 + topic.length + 4 + body.welcome.length);
  return out;
}
