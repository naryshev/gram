import { and, asc, eq, sql } from "drizzle-orm";
import {
  HISTORY_BACKUP_MAX_ACCOUNT_BYTES,
  HISTORY_BACKUP_MAX_CHUNK_BYTES,
  HISTORY_BACKUP_MAX_CHUNKS,
  HISTORY_BACKUP_MAX_WRAPPERS,
  ErrorCode,
  type HistoryBackupGetChunkResponse,
  type HistoryBackupGetWrapperResponse,
  type HistoryBackupListChunksResponse,
  type HistoryBackupListWrappersResponse,
  type HistoryBackupMetadata,
} from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Database } from "../db/client.js";
import {
  devices,
  historyBackupAccounts,
  historyBackupChunks,
  historyBackupPendingDeletes,
  historyBackupWrapKeys,
  historyBackupWrappers,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { BlobStore } from "../blobs/store.js";

const NOT_FOUND = "backup object not found";

function objectKey(account: string, kind: "chunk" | "wrapper", id: string): string {
  return `history-backup/${account}/${kind}/${id}`;
}

function emptyMetadata(): HistoryBackupMetadata {
  return {
    enabled: true,
    totalBytes: 0,
    chunkCount: 0,
    lastBackupAt: null,
    updatedAt: new Date(0).toISOString(),
  };
}

async function ensureAccountRow(db: Database, account: string): Promise<void> {
  await db.insert(historyBackupAccounts).values({ account }).onConflictDoNothing();
}

export async function getHistoryBackup(db: Database, account: string): Promise<HistoryBackupMetadata> {
  const rows = await db
    .select()
    .from(historyBackupAccounts)
    .where(eq(historyBackupAccounts.account, account))
    .limit(1);
  const row = rows[0];
  if (!row) return emptyMetadata();
  const latest = await db
    .select({ createdAt: historyBackupChunks.createdAt })
    .from(historyBackupChunks)
    .where(eq(historyBackupChunks.account, account))
    .orderBy(sql`${historyBackupChunks.createdAt} desc`)
    .limit(1);
  return {
    enabled: row.enabled,
    totalBytes: Number(row.totalBytes),
    chunkCount: row.chunkCount,
    lastBackupAt: latest[0]?.createdAt.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function historyBackupEtag(meta: HistoryBackupMetadata): string {
  return `"${meta.updatedAt}:${meta.chunkCount}:${meta.totalBytes}:${meta.enabled ? 1 : 0}"`;
}

export async function putHistoryBackupEnabled(
  db: Database,
  account: string,
  enabled: boolean,
): Promise<HistoryBackupMetadata> {
  await ensureAccountRow(db, account);
  await db
    .update(historyBackupAccounts)
    .set({ enabled, updatedAt: new Date() })
    .where(eq(historyBackupAccounts.account, account));
  return getHistoryBackup(db, account);
}

function decodeCiphertext(ciphertext: string, expectedHash: string): Uint8Array {
  const bytes = decodeBase64Url(ciphertext);
  if (!bytes || bytes.byteLength < 1) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "ciphertext must be unpadded base64url");
  }
  if (bytes.byteLength > HISTORY_BACKUP_MAX_CHUNK_BYTES) {
    throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "chunk exceeds the size cap");
  }
  if (encodeBase64Url(sha256(bytes)) !== expectedHash) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "sha256 does not match ciphertext");
  }
  return bytes;
}

export async function putHistoryBackupChunk(
  db: Database,
  store: BlobStore,
  account: string,
  input: { ciphertext: string; sha256: string },
) {
  const bytes = decodeCiphertext(input.ciphertext, input.sha256);
  await ensureAccountRow(db, account);
  const existing = await db
    .select()
    .from(historyBackupChunks)
    .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
    .limit(1);
  if (existing[0]) {
    return {
      chunkId: existing[0].chunkId,
      seq: existing[0].seq,
      size: existing[0].size,
      createdAt: existing[0].createdAt.toISOString(),
    };
  }
  const meta = await getHistoryBackup(db, account);
  if (!meta.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
  if (meta.chunkCount + 1 > HISTORY_BACKUP_MAX_CHUNKS || meta.totalBytes + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES) {
    throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
  }
  const key = objectKey(account, "chunk", input.sha256);
  await store.putObject(key, bytes);
  const inserted = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const seq = rows[0]?.nextSeq ?? 1;
    await tx.insert(historyBackupChunks).values({
      account,
      chunkId: input.sha256,
      seq,
      size: bytes.byteLength,
      objectKey: key,
    });
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`${historyBackupAccounts.totalBytes} + ${bytes.byteLength}`,
        chunkCount: sql`${historyBackupAccounts.chunkCount} + 1`,
        nextSeq: seq + 1,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
    return seq;
  });
  return {
    chunkId: input.sha256,
    seq: inserted,
    size: bytes.byteLength,
    createdAt: new Date().toISOString(),
  };
}

export async function listHistoryBackupChunks(
  db: Database,
  account: string,
): Promise<HistoryBackupListChunksResponse> {
  const rows = await db
    .select()
    .from(historyBackupChunks)
    .where(eq(historyBackupChunks.account, account))
    .orderBy(asc(historyBackupChunks.seq));
  return {
    chunks: rows.map((row) => ({
      chunkId: row.chunkId,
      seq: row.seq,
      size: row.size,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

export async function getHistoryBackupChunk(
  db: Database,
  store: BlobStore,
  account: string,
  chunkId: string,
): Promise<HistoryBackupGetChunkResponse> {
  const rows = await db
    .select()
    .from(historyBackupChunks)
    .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, chunkId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new HttpError(404, ErrorCode.NOT_FOUND, NOT_FOUND);
  const bytes = await store.getObject(row.objectKey);
  if (!bytes) throw new HttpError(404, ErrorCode.NOT_FOUND, NOT_FOUND);
  return {
    chunkId: row.chunkId,
    seq: row.seq,
    size: row.size,
    createdAt: row.createdAt.toISOString(),
    ciphertext: encodeBase64Url(bytes),
  };
}

export async function putHistoryBackupWrapper(
  db: Database,
  store: BlobStore,
  account: string,
  input: { ciphertext: string; sha256: string },
) {
  const bytes = decodeCiphertext(input.ciphertext, input.sha256);
  await ensureAccountRow(db, account);
  const existing = await db
    .select()
    .from(historyBackupWrappers)
    .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, input.sha256)))
    .limit(1);
  if (existing[0]) {
    return {
      wrapperId: existing[0].wrapperId,
      seq: existing[0].seq,
      size: existing[0].size,
      createdAt: existing[0].createdAt.toISOString(),
    };
  }
  const count = await db
    .select({ n: sql<number>`count(*)` })
    .from(historyBackupWrappers)
    .where(eq(historyBackupWrappers.account, account));
  if (Number(count[0]?.n ?? 0) >= HISTORY_BACKUP_MAX_WRAPPERS) {
    throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
  }
  const key = objectKey(account, "wrapper", input.sha256);
  await store.putObject(key, bytes);
  const seqRows = await db
    .select({ n: sql<number>`coalesce(max(${historyBackupWrappers.seq}), 0)` })
    .from(historyBackupWrappers)
    .where(eq(historyBackupWrappers.account, account));
  const seq = Number(seqRows[0]?.n ?? 0) + 1;
  await db.insert(historyBackupWrappers).values({
    account,
    wrapperId: input.sha256,
    seq,
    size: bytes.byteLength,
    objectKey: key,
  });
  await db
    .update(historyBackupAccounts)
    .set({ updatedAt: new Date() })
    .where(eq(historyBackupAccounts.account, account));
  return { wrapperId: input.sha256, seq, size: bytes.byteLength, createdAt: new Date().toISOString() };
}

export async function listHistoryBackupWrappers(
  db: Database,
  account: string,
): Promise<HistoryBackupListWrappersResponse> {
  const rows = await db
    .select()
    .from(historyBackupWrappers)
    .where(eq(historyBackupWrappers.account, account))
    .orderBy(asc(historyBackupWrappers.seq));
  return {
    wrappers: rows.map((row) => ({
      wrapperId: row.wrapperId,
      seq: row.seq,
      size: row.size,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

export async function getHistoryBackupWrapper(
  db: Database,
  store: BlobStore,
  account: string,
  wrapperId: string,
): Promise<HistoryBackupGetWrapperResponse> {
  const rows = await db
    .select()
    .from(historyBackupWrappers)
    .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, wrapperId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new HttpError(404, ErrorCode.NOT_FOUND, NOT_FOUND);
  const bytes = await store.getObject(row.objectKey);
  if (!bytes) throw new HttpError(404, ErrorCode.NOT_FOUND, NOT_FOUND);
  return {
    wrapperId: row.wrapperId,
    seq: row.seq,
    size: row.size,
    createdAt: row.createdAt.toISOString(),
    ciphertext: encodeBase64Url(bytes),
  };
}

export async function deleteHistoryBackup(db: Database, store: BlobStore, account: string): Promise<void> {
  const keys = await db.transaction(async (tx) => {
    const chunks = await tx
      .select({ objectKey: historyBackupChunks.objectKey })
      .from(historyBackupChunks)
      .where(eq(historyBackupChunks.account, account));
    const wrappers = await tx
      .select({ objectKey: historyBackupWrappers.objectKey })
      .from(historyBackupWrappers)
      .where(eq(historyBackupWrappers.account, account));
    const objectKeys = [...chunks, ...wrappers].map((row) => row.objectKey);
    for (const key of objectKeys) {
      await tx.insert(historyBackupPendingDeletes).values({ objectKey: key, account }).onConflictDoNothing();
    }
    await tx.delete(historyBackupChunks).where(eq(historyBackupChunks.account, account));
    await tx.delete(historyBackupWrappers).where(eq(historyBackupWrappers.account, account));
    await tx.delete(historyBackupWrapKeys).where(eq(historyBackupWrapKeys.account, account));
    await tx.delete(historyBackupAccounts).where(eq(historyBackupAccounts.account, account));
    return objectKeys;
  });
  await sweepHistoryBackupDeletes(db, store, keys);
}

export async function sweepHistoryBackupDeletes(
  db: Database,
  store: BlobStore,
  only?: string[],
): Promise<void> {
  const rows = only
    ? only.map((objectKey) => ({ objectKey }))
    : await db.select({ objectKey: historyBackupPendingDeletes.objectKey }).from(historyBackupPendingDeletes);
  for (const row of rows) {
    try {
      await store.deleteObject(row.objectKey);
      await db.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
    } catch {
      // Leave the row for the next sweep.
    }
  }
}

export async function putHistoryBackupWrapKey(
  db: Database,
  account: string,
  deviceId: string,
  wrapPk: string,
): Promise<void> {
  await db
    .insert(historyBackupWrapKeys)
    .values({ account, deviceId, wrapPk, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [historyBackupWrapKeys.account, historyBackupWrapKeys.deviceId],
      set: { wrapPk, updatedAt: new Date() },
    });
}

export async function listHistoryBackupWrapKeys(db: Database, account: string) {
  const active = await db
    .select({ deviceId: devices.deviceId })
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.status, "active")));
  const keys = await db
    .select()
    .from(historyBackupWrapKeys)
    .where(eq(historyBackupWrapKeys.account, account));
  const byId = new Map(keys.map((row) => [row.deviceId, row.wrapPk]));
  return {
    devices: active.map((device) => ({
      deviceId: device.deviceId,
      wrapPk: byId.get(device.deviceId) ?? null,
    })),
  };
}
