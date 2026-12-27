export interface BlobStore {
  presignUpload(blobId: string, size: number, sha256: string): Promise<string>;
  presignDownload(blobId: string): Promise<string>;
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();

  async presignUpload(blobId: string): Promise<string> {
    return `http://127.0.0.1/memory-blobs/${blobId}?upload=1`;
  }

  async presignDownload(blobId: string): Promise<string> {
    return `http://127.0.0.1/memory-blobs/${blobId}`;
  }
}
