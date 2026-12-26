import { describe, expect, it, vi } from "vitest";
import { createHttpBlobStore } from "../src/adapters/blob-store.js";
import { blobStoreEndpoint, isAllowedBlobTransferUrl } from "../src/lib/config.js";
import { createChatService } from "../src/lib/chat-service.js";
import { createMemoryBlobStore } from "../src/adapters/blob-store.js";
import { memoryKeyStore } from "@gram/crypto";

describe("PR7 review nits", () => {
  it("allows https blob origins and local http only", () => {
    expect(isAllowedBlobTransferUrl("https://r2.example/upload")).toBe(true);
    expect(isAllowedBlobTransferUrl("http://localhost:8787/upload")).toBe(true);
    expect(isAllowedBlobTransferUrl("http://127.0.0.1:8787/upload")).toBe(true);
    expect(isAllowedBlobTransferUrl("http://evil.example/upload")).toBe(false);
    expect(isAllowedBlobTransferUrl("javascript:alert(1)")).toBe(false);
  });

  it("rejects a non-https production blob endpoint", () => {
    vi.stubEnv("VITE_GRAM_BLOB_ENDPOINT", "http://blobs.example");
    expect(blobStoreEndpoint()).toBeNull();
    vi.stubEnv("VITE_GRAM_BLOB_ENDPOINT", "https://blobs.example");
    expect(blobStoreEndpoint()).toBe("https://blobs.example");
    vi.unstubAllEnvs();
  });

  it("refuses a presigned upload URL that is not https or local http", async () => {
    const store = createHttpBlobStore("https://blobs.example", async () =>
      Response.json({
        blobId: "abcdefghijklmnopqrstuv",
        uploadUrl: "http://evil.example/put",
      }),
    );
    await expect(store.uploadAttachment(new Uint8Array([1, 2, 3]), new Uint8Array(32))).rejects.toThrow(
      /https or local http/,
    );
  });

  it("rejects an oversize attachment before reading file bytes or uploading", async () => {
    const blobs = createMemoryBlobStore();
    const upload = vi.spyOn(blobs, "uploadAttachment");
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      "0.0.77",
      () => memoryKeyStore(),
      blobs,
    );
    const file = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "big.bin");
    const read = vi.spyOn(file, "arrayBuffer");
    await expect(chat.sendAttachment({ kind: "dm", peer: "0.0.200" }, file)).rejects.toThrow(/8 MB/);
    expect(read).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});
