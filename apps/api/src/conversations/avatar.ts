import { createHash } from "node:crypto";
import {
  CONVERSATION_AVATAR_MAX_BYTES,
  CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH,
  ErrorCode,
} from "@gram/api-client";
import { HttpError } from "../errors.js";

const AVATAR_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

type AllowedAvatarMime = "jpeg" | "png" | "webp";

function matchesMagicBytes(mime: AllowedAvatarMime, bytes: Buffer): boolean {
  if (mime === "jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  // webp: RIFF <4 bytes size> WEBP
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

/** PNG: walk the chunks and require the IEND chunk to be the last bytes. */
function hasExactPngEnd(bytes: Buffer): boolean {
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    if (bytes.toString("ascii", offset + 4, offset + 8) === "IEND") {
      return (
        length === 0 &&
        end === bytes.length &&
        bytes.readUInt32BE(offset + 8) === 0xae426082
      );
    }
    offset = end;
  }
  return false;
}

/**
 * JPEG: walk markers (skipping length-delimited metadata such as EXIF thumbnails)
 * and require the primary image's EOI (FF D9) to be the last bytes.
 */
function hasExactJpegEnd(bytes: Buffer): boolean {
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return false;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9) return offset === bytes.length;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00 || marker === 0xd8) return false;
    if (offset + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    offset += length;
    if (marker === 0xda) {
      // Entropy-coded scan data: FF00 is a stuffed byte, FFD0-FFD7 are restart markers.
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const next = bytes[offset + 1];
        if (next === 0x00 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (next === 0xff) {
          offset += 1;
          continue;
        }
        break;
      }
    }
  }
  return false;
}

function hasExactImageEnd(mime: AllowedAvatarMime, bytes: Buffer): boolean {
  if (mime === "png") return hasExactPngEnd(bytes);
  if (mime === "jpeg") return hasExactJpegEnd(bytes);
  // WebP: the RIFF size counts every byte after the 8-byte RIFF header.
  return bytes.readUInt32LE(4) === bytes.length - 8;
}

/** Short content hash (first 16 hex chars of SHA-256) identifying an avatar. */
export function conversationAvatarHash(avatar: string | null): string | null {
  if (avatar === null) return null;
  return createHash("sha256").update(avatar, "utf8").digest("hex").slice(0, 16);
}

export function conversationAvatarEtag(hash: string | null): string {
  return `"${hash ?? "none"}"`;
}

/**
 * Validate a conversation avatar value for PATCH /v1/conversations/:id.
 * Allows null (removes the avatar) or a strict base64 data URL for jpeg, png, or webp
 * whose decoded payload is <= 40 KiB and matches the declared image magic bytes.
 */
export function validateConversationAvatar(raw: string | null): string | null {
  if (raw === null) return null;
  if (raw.length > CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "avatar exceeds 40 KB limit");
  }
  const match = AVATAR_DATA_URL_RE.exec(raw);
  if (!match) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "avatar must be a base64 jpeg, png, or webp data URL",
    );
  }
  const mime = match[1] as AllowedAvatarMime;
  const b64 = match[2]!;
  if (b64.length === 0 || b64.length % 4 !== 0) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "avatar contains invalid base64");
  }
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const expectedBytes = (b64.length * 3) / 4 - padding;
  if (expectedBytes <= 0 || expectedBytes > CONVERSATION_AVATAR_MAX_BYTES) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "avatar exceeds 40 KB limit");
  }
  const decoded = Buffer.from(b64, "base64");
  if (decoded.length !== expectedBytes || decoded.toString("base64") !== b64) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "avatar contains invalid base64");
  }
  if (!matchesMagicBytes(mime, decoded)) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "avatar bytes do not match declared image type",
    );
  }
  if (!hasExactImageEnd(mime, decoded)) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "avatar is truncated or contains data after the end of the image",
    );
  }
  return raw;
}
