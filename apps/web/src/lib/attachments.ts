import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  MAX_BLOB_ATTACHMENT,
  decodeBase64Url,
  encodeBase64Url,
  type AppMessage,
} from "@gram/protocol";

export const ATTACHMENT_TAG_BYTES = 16;
export const MAX_ATTACHMENT_PLAINTEXT = MAX_BLOB_ATTACHMENT - ATTACHMENT_TAG_BYTES;

export const ATTACHMENT_EMPTY_MESSAGE = "Choose a file that is larger than 0 bytes.";
export const ATTACHMENT_OVERSIZE_MESSAGE =
  "Attachments must be 8 MB or smaller. This file is over the encrypted attachment cap.";

export type AttachDesc = Extract<AppMessage, { t: "attach" }>;

export interface EncryptedAttachment {
  ciphertext: Uint8Array;
  key: Uint8Array;
  nonce: Uint8Array;
  ctSha256: Uint8Array;
  size: number;
}

export function assertAttachmentPlaintextSize(size: number): void {
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error(ATTACHMENT_EMPTY_MESSAGE);
  }
  if (size > MAX_ATTACHMENT_PLAINTEXT || size > MAX_BLOB_ATTACHMENT) {
    throw new Error(ATTACHMENT_OVERSIZE_MESSAGE);
  }
}

export function encryptAttachmentBytes(plaintext: Uint8Array): EncryptedAttachment {
  assertAttachmentPlaintextSize(plaintext.byteLength);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(plaintext);
  if (ciphertext.byteLength > MAX_BLOB_ATTACHMENT) {
    throw new Error(ATTACHMENT_OVERSIZE_MESSAGE);
  }
  return {
    ciphertext,
    key,
    nonce,
    ctSha256: sha256(ciphertext),
    size: ciphertext.byteLength,
  };
}

export function verifyAttachmentCiphertext(
  ciphertext: Uint8Array,
  desc: Pick<AttachDesc, "size" | "ct_sha256">,
): void {
  if (desc.size <= 0 || ciphertext.byteLength !== desc.size) {
    throw new Error("Attachment ciphertext length does not match the encrypted descriptor.");
  }
  if (ciphertext.byteLength > MAX_BLOB_ATTACHMENT) {
    throw new Error(ATTACHMENT_OVERSIZE_MESSAGE);
  }
  const expected = decodeBase64Url(desc.ct_sha256);
  if (!expected || expected.byteLength !== 32) {
    throw new Error("Attachment descriptor hash is not unpadded base64url.");
  }
  const actual = sha256(ciphertext);
  if (actual.byteLength !== expected.byteLength) {
    throw new Error("Attachment ciphertext hash does not match.");
  }
  let diff = 0;
  for (let i = 0; i < actual.byteLength; i++) {
    diff |= (actual[i] ?? 0) ^ (expected[i] ?? 0);
  }
  if (diff !== 0) {
    throw new Error("Attachment ciphertext hash does not match.");
  }
}

export function decryptAttachmentBytes(ciphertext: Uint8Array, desc: AttachDesc): Uint8Array {
  verifyAttachmentCiphertext(ciphertext, desc);
  const key = decodeBase64Url(desc.key);
  const nonce = decodeBase64Url(desc.nonce);
  if (!key || key.byteLength !== 32 || !nonce || nonce.byteLength !== 24) {
    throw new Error("Attachment key or nonce is not unpadded base64url.");
  }
  return xchacha20poly1305(key, nonce).decrypt(ciphertext);
}

export function attachmentDescriptor(input: {
  blobId: string;
  encrypted: EncryptedAttachment;
  mime: string;
  name: string;
  caption?: string;
}): AttachDesc {
  return {
    v: 1,
    t: "attach",
    id: crypto.randomUUID(),
    blob: input.blobId,
    key: encodeBase64Url(input.encrypted.key),
    nonce: encodeBase64Url(input.encrypted.nonce),
    ct_sha256: encodeBase64Url(input.encrypted.ctSha256),
    size: input.encrypted.size,
    mime: input.mime,
    name: input.name,
    ...(input.caption ? { caption: input.caption } : {}),
  };
}
