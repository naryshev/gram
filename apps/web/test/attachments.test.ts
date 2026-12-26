import { MAX_BLOB_ATTACHMENT } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import { createMemoryBlobStore, createUnconfiguredBlobStore } from "../src/adapters/blob-store.js";
import {
  ATTACHMENT_OVERSIZE_MESSAGE,
  decryptAttachmentBytes,
  encryptAttachmentBytes,
  attachmentDescriptor,
} from "../src/lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../src/lib/config.js";

describe("encrypted attachments", () => {
  it("rejects empty and oversize plaintext before encryption", () => {
    expect(() => encryptAttachmentBytes(new Uint8Array())).toThrow(/larger than 0/);
    expect(() => encryptAttachmentBytes(new Uint8Array(MAX_BLOB_ATTACHMENT + 1))).toThrow(
      ATTACHMENT_OVERSIZE_MESSAGE,
    );
  });

  it("round-trips XChaCha20-Poly1305 and checks length plus sha256 before decrypt", () => {
    const plaintext = new TextEncoder().encode("gram attachment");
    const encrypted = encryptAttachmentBytes(plaintext);
    const desc = attachmentDescriptor({
      blobId: "abcdefghijklmnopqrstuv",
      encrypted,
      mime: "text/plain",
      name: "note.txt",
    });
    expect(Array.from(decryptAttachmentBytes(encrypted.ciphertext, desc))).toEqual(Array.from(plaintext));
    const tampered = new Uint8Array(encrypted.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(() => decryptAttachmentBytes(tampered, desc)).toThrow(/hash does not match/);
  });

  it("refuses uploads when no blob store endpoint is configured", async () => {
    const store = createUnconfiguredBlobStore();
    expect(store.configured).toBe(false);
    await expect(store.uploadAttachment(new Uint8Array([1, 2, 3]), new Uint8Array(32))).rejects.toThrow(
      MISSING_BLOB_STORE_NOTICE,
    );
  });

  it("stores ciphertext through the adapter seam without inventing a blob id format", async () => {
    const store = createMemoryBlobStore();
    const encrypted = encryptAttachmentBytes(new TextEncoder().encode("hello"));
    const uploaded = await store.uploadAttachment(encrypted.ciphertext, encrypted.ctSha256);
    expect(uploaded.blobId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Array.from(await store.downloadAttachment(uploaded.blobId))).toEqual(
      Array.from(encrypted.ciphertext),
    );
  });
});
