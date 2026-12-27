import {
  BlobPurpose,
  MAX_BLOB_ATTACHMENT,
  decodeBase64Url,
  encodeBase64Url,
} from "@gram/protocol";
import { isAllowedBlobTransferUrl, MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";

const BLOB_ID = /^[A-Za-z0-9_-]{22}$/;

export interface BlobUploadResult {
  blobId: string;
}

export interface BlobStore {
  readonly configured: boolean;
  uploadAttachment(
    ciphertext: Uint8Array,
    sha256: Uint8Array,
    onProgress?: (ratio: number) => void,
  ): Promise<BlobUploadResult>;
  downloadAttachment(blobId: string, onProgress?: (ratio: number) => void): Promise<Uint8Array>;
}

export function isBlobId(value: string): boolean {
  return BLOB_ID.test(value);
}

export function createUnconfiguredBlobStore(): BlobStore {
  return {
    configured: false,
    async uploadAttachment() {
      throw new Error(MISSING_BLOB_STORE_NOTICE);
    },
    async downloadAttachment() {
      throw new Error(MISSING_BLOB_STORE_NOTICE);
    },
  };
}

export function createMemoryBlobStore(): BlobStore {
  const blobs = new Map<string, Uint8Array>();
  return {
    configured: true,
    async uploadAttachment(ciphertext, _sha256, onProgress) {
      if (ciphertext.byteLength <= 0 || ciphertext.byteLength > MAX_BLOB_ATTACHMENT) {
        throw new Error("Attachment ciphertext is outside the 8 MB blob cap.");
      }
      const blobId = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      blobs.set(blobId, new Uint8Array(ciphertext));
      onProgress?.(1);
      return { blobId };
    },
    async downloadAttachment(blobId, onProgress) {
      if (!isBlobId(blobId)) throw new Error("Attachment blob id is invalid.");
      const found = blobs.get(blobId);
      if (!found) throw new Error("Attachment blob was not found.");
      onProgress?.(1);
      return new Uint8Array(found);
    },
  };
}

interface PresignResponse {
  blobId?: unknown;
  uploadUrl?: unknown;
}

function putWithProgress(
  url: string,
  body: Uint8Array,
  onProgress?: (ratio: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve();
        return;
      }
      reject(new Error(`Blob upload failed with HTTP ${xhr.status}.`));
    };
    xhr.onerror = () => reject(new Error("Blob upload failed."));
    xhr.send(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer);
  });
}

export function createApiBlobStore(
  api: {
    blobsPresignUpload(body: {
      size: number;
      sha256: string;
      purpose: "body" | "mls" | "attachment";
    }): Promise<{ blobId: string; uploadUrl: string }>;
    blobsPresignDownload(blobId: string): Promise<{ blobId: string; downloadUrl: string }>;
  },
  fetchImpl: typeof fetch = fetch,
): BlobStore {
  return {
    configured: true,
    async uploadAttachment(ciphertext, sha256, onProgress) {
      if (ciphertext.byteLength <= 0 || ciphertext.byteLength > MAX_BLOB_ATTACHMENT) {
        throw new Error("Attachment ciphertext is outside the 8 MB blob cap.");
      }
      const presign = await api.blobsPresignUpload({
        size: ciphertext.byteLength,
        sha256: encodeBase64Url(sha256),
        purpose: BlobPurpose.attachment,
      });
      if (!isBlobId(presign.blobId)) {
        throw new Error("Blob store returned an invalid blob id.");
      }
      if (!isAllowedBlobTransferUrl(presign.uploadUrl)) {
        throw new Error("Blob store returned an upload URL that is not https or local http.");
      }
      await putWithProgress(presign.uploadUrl, ciphertext, onProgress);
      return { blobId: presign.blobId };
    },
    async downloadAttachment(blobId, onProgress) {
      if (!isBlobId(blobId)) throw new Error("Attachment blob id is invalid.");
      const presign = await api.blobsPresignDownload(blobId);
      if (!isAllowedBlobTransferUrl(presign.downloadUrl)) {
        throw new Error("Blob store returned a download URL that is not https or local http.");
      }
      const response = await fetchImpl(presign.downloadUrl);
      if (!response.ok) {
        throw new Error(`Blob download failed with HTTP ${response.status}.`);
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      onProgress?.(1);
      return buffer;
    },
  };
}

/** Talks to Backend `POST /v1/blobs` and the returned R2 presigned URLs. */
export function createHttpBlobStore(endpoint: string, fetchImpl: typeof fetch = fetch): BlobStore {
  const origin = endpoint.replace(/\/+$/, "");
  return {
    configured: true,
    async uploadAttachment(ciphertext, sha256, onProgress) {
      if (ciphertext.byteLength <= 0 || ciphertext.byteLength > MAX_BLOB_ATTACHMENT) {
        throw new Error("Attachment ciphertext is outside the 8 MB blob cap.");
      }
      const presign = await fetchImpl(`${origin}/v1/blobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          size: ciphertext.byteLength,
          sha256: encodeBase64Url(sha256),
          purpose: BlobPurpose.attachment,
        }),
      });
      if (!presign.ok) {
        throw new Error(`Blob store refused the upload (${presign.status}).`);
      }
      const body = (await presign.json()) as PresignResponse;
      if (typeof body.blobId !== "string" || !isBlobId(body.blobId)) {
        throw new Error("Blob store returned an invalid blob id.");
      }
      if (typeof body.uploadUrl !== "string" || body.uploadUrl.length === 0) {
        throw new Error("Blob store did not return a presigned upload URL.");
      }
      if (!isAllowedBlobTransferUrl(body.uploadUrl)) {
        throw new Error("Blob store returned an upload URL that is not https or local http.");
      }
      await putWithProgress(body.uploadUrl, ciphertext, onProgress);
      return { blobId: body.blobId };
    },
    async downloadAttachment(blobId, onProgress) {
      if (!isBlobId(blobId)) throw new Error("Attachment blob id is invalid.");
      const response = await fetchImpl(`${origin}/v1/blobs/${blobId}`);
      if (!response.ok) {
        throw new Error(`Blob download failed with HTTP ${response.status}.`);
      }
      const buffer = new Uint8Array(await response.arrayBuffer());
      onProgress?.(1);
      return buffer;
    },
  };
}

export function sha256FromDescriptor(ctSha256: string): Uint8Array {
  const decoded = decodeBase64Url(ctSha256);
  if (!decoded || decoded.byteLength !== 32) {
    throw new Error("Attachment descriptor hash is not unpadded base64url.");
  }
  return decoded;
}
