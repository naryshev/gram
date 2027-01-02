import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ApiConfig } from "../config.js";
import type { BlobStore } from "./store.js";

export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: ApiConfig["s3"]) {
    this.bucket = config.bucket;
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    });
  }

  async presignUpload(blobId: string, size: number, sha256: string): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: blobId,
      ContentLength: size,
      ContentType: "application/octet-stream",
      Metadata: { sha256 },
    });
    return getSignedUrl(this.client, command, {
      expiresIn: 600,
      signableHeaders: new Set(["content-type"]),
    });
  }

  async presignDownload(blobId: string): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: blobId,
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: "attachment",
    });
    return getSignedUrl(this.client, command, { expiresIn: 600 });
  }

  async putObject(key: string, bytes: Uint8Array): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: "application/octet-stream",
      }),
    );
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
      if (!result.Body) return null;
      return new Uint8Array(await result.Body.transformToByteArray());
    } catch (cause) {
      const name = cause && typeof cause === "object" && "name" in cause ? String(cause.name) : "";
      if (name === "NoSuchKey" || name === "NotFound") return null;
      throw cause;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }
}
