import { and, eq, sql } from "drizzle-orm";
import { ErrorCode, BLOB_SIZE_CAPS } from "@gram/api-client";
import { encodeBase64Url } from "@gram/protocol";
import type { Database } from "../db/client.js";
import { blobUsage, blobs } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiConfig } from "../config.js";
import type { BlobStore } from "./store.js";

function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function newBlobId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export async function presignUpload(
  db: Database,
  store: BlobStore,
  config: ApiConfig,
  account: string,
  input: { size: number; sha256: string; purpose: "body" | "mls" | "attachment" },
) {
  if (input.size < 1) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "size must be >= 1");
  const cap = BLOB_SIZE_CAPS[input.purpose];
  if (input.size > cap) {
    throw new HttpError(400, ErrorCode.PAYLOAD_TOO_LARGE, `size exceeds the ${input.purpose} cap`);
  }
  const day = utcDay();
  const usage = await db
    .select()
    .from(blobUsage)
    .where(and(eq(blobUsage.account, account), eq(blobUsage.day, day)))
    .limit(1);
  const used = usage[0]?.bytes ?? 0;
  if (used + input.size > config.blobDailyQuotaBytes) {
    throw new HttpError(429, ErrorCode.QUOTA_EXCEEDED, "daily blob quota exceeded");
  }
  const blobId = newBlobId();
  await db.insert(blobs).values({
    id: blobId,
    uploader: account,
    size: input.size,
    sha256: input.sha256,
    purpose: input.purpose,
  });
  await db
    .insert(blobUsage)
    .values({ account, day, bytes: input.size })
    .onConflictDoUpdate({
      target: [blobUsage.account, blobUsage.day],
      set: { bytes: sql`${blobUsage.bytes} + ${input.size}` },
    });
  const uploadUrl = await store.presignUpload(blobId, input.size, input.sha256);
  return { blobId, uploadUrl };
}

export async function presignDownload(db: Database, store: BlobStore, blobId: string) {
  const rows = await db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
  if (!rows[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "blob not found");
  return store.presignDownload(blobId);
}
