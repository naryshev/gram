export interface BlobStore {
  presignUpload(blobId: string, size: number, sha256: string): Promise<string>;
  presignDownload(blobId: string): Promise<string>;
  putObject(key: string, bytes: Uint8Array): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
  deleteObject(key: string): Promise<void>;
}

export class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();

  async presignUpload(blobId: string): Promise<string> {
    return `http://127.0.0.1/memory-blobs/${blobId}?upload=1`;
  }

  async presignDownload(blobId: string): Promise<string> {
    return `http://127.0.0.1/memory-blobs/${blobId}`;
  }

  async putObject(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, new Uint8Array(bytes));
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const value = this.objects.get(key);
    return value ? new Uint8Array(value) : null;
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }
}
