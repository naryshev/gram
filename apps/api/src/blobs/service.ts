import { and, eq, sql } from "drizzle-orm";
import { ErrorCode, BLOB_SIZE_CAPS } from "@gram/api-client";
import { encodeBase64Url } from "@gram/protocol";
import type { Database } from "../db/client.js";
import { acl, blobs } from "../db/schema.js";
import { HttpError, nextUtcMidnight, utcDayEnd } from "../errors.js";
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
  input: {
    size: number;
    sha256: string;
    purpose: "body" | "mls" | "attachment";
    conversationId?: string;
  },
) {
  if (input.size < 1) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "size must be >= 1");
  const cap = BLOB_SIZE_CAPS[input.purpose];
  if (input.size > cap) {
    throw new HttpError(400, ErrorCode.PAYLOAD_TOO_LARGE, `size exceeds the ${input.purpose} cap`);
  }
  if (input.size > config.blobDailyQuotaBytes) {
    throw new HttpError(429, ErrorCode.QUOTA_EXCEEDED, "daily blob quota exceeded", nextUtcMidnight());
  }
  if (input.conversationId) {
    const member = await db
      .select()
      .from(acl)
      .where(and(eq(acl.conversationId, input.conversationId), eq(acl.account, account)))
      .limit(1);
    if (!member[0]) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not on the conversation ACL");
    }
  }
  const day = utcDay();
  const claimed = await db.execute(sql`
    INSERT INTO blob_usage (account, day, bytes)
    VALUES (${account}, ${day}::date, ${input.size})
    ON CONFLICT (account, day) DO UPDATE
    SET bytes = blob_usage.bytes + EXCLUDED.bytes
    WHERE blob_usage.bytes + EXCLUDED.bytes <= ${config.blobDailyQuotaBytes}
    RETURNING bytes
  `);
  const rows = claimed as unknown as Array<{ bytes: number }>;
  if (rows.length === 0) {
    throw new HttpError(429, ErrorCode.QUOTA_EXCEEDED, "daily blob quota exceeded", utcDayEnd(day));
  }
  const blobId = newBlobId();
  await db.insert(blobs).values({
    id: blobId,
    uploader: account,
    size: input.size,
    sha256: input.sha256,
    purpose: input.purpose,
    conversationId: input.conversationId ?? null,
  });
  const uploadUrl = await store.presignUpload(blobId, input.size, input.sha256);
  return { blobId, uploadUrl };
}

export async function presignDownload(
  db: Database,
  store: BlobStore,
  blobId: string,
  callerAccount: string,
) {
  const rows = await db.select().from(blobs).where(eq(blobs.id, blobId)).limit(1);
  const blob = rows[0];
  if (!blob) throw new HttpError(404, ErrorCode.NOT_FOUND, "blob not found");

  if (blob.uploader !== callerAccount) {
    if (blob.conversationId) {
      const member = await db
        .select()
        .from(acl)
        .where(and(eq(acl.conversationId, blob.conversationId), eq(acl.account, callerAccount)))
        .limit(1);
      if (!member[0]) {
        throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not authorized to download this blob");
      }
    } else {
      const shared = await db.execute(sql`
        SELECT 1
        FROM acl a1
        INNER JOIN acl a2 ON a1.conversation_id = a2.conversation_id
        WHERE a1.account = ${blob.uploader}
          AND a2.account = ${callerAccount}
        LIMIT 1
      `);
      const sharedRows = shared as unknown as Array<Record<string, unknown>>;
      if (sharedRows.length === 0) {
        throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not authorized to download this blob");
      }
    }
  }

  return store.presignDownload(blobId);
}
