import { and, asc, eq, lte, sql } from "drizzle-orm";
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
const SWEEP_MAX_ATTEMPTS = 8;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

function objectKey(account: string, kind: "chunk" | "wrapper", id: string, generation: number): string {
  return `history-backup/${account}/${kind}/${id}/g${generation}`;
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

async function lockAccount(tx: Tx, account: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:history-backup:" + account}))`);
}

async function ensureAccountRow(tx: Tx, account: string): Promise<void> {
  await tx.insert(historyBackupAccounts).values({ account }).onConflictDoNothing();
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

export function historyBackupListEtag(ids: string[]): string {
  return `"${encodeBase64Url(sha256(new TextEncoder().encode(ids.join("\n"))))}"`;
}

export async function putHistoryBackupEnabled(
  db: Database,
  account: string,
  enabled: boolean,
): Promise<HistoryBackupMetadata> {
  await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    await ensureAccountRow(tx, account);
    await tx
      .update(historyBackupAccounts)
      .set({ enabled, updatedAt: new Date() })
      .where(eq(historyBackupAccounts.account, account));
  });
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

async function liveObjectKey(db: Database, objectKeyValue: string): Promise<boolean> {
  const chunk = await db
    .select({ objectKey: historyBackupChunks.objectKey })
    .from(historyBackupChunks)
    .where(eq(historyBackupChunks.objectKey, objectKeyValue))
    .limit(1);
  if (chunk[0]) return true;
  const wrapper = await db
    .select({ objectKey: historyBackupWrappers.objectKey })
    .from(historyBackupWrappers)
    .where(eq(historyBackupWrappers.objectKey, objectKeyValue))
    .limit(1);
  return Boolean(wrapper[0]);
}

export async function putHistoryBackupChunk(
  db: Database,
  store: BlobStore,
  account: string,
  input: { ciphertext: string; sha256: string; keyId: string },
) {
  const bytes = decodeCiphertext(input.ciphertext, input.sha256);
  const prepared = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    await ensureAccountRow(tx, account);
    const existing = await tx
      .select()
      .from(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
      .limit(1);
    if (existing[0]) {
      return { existing: existing[0], key: existing[0].objectKey, seq: existing[0].seq };
    }
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0]!;
    if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    if (
      row.chunkCount + 1 > HISTORY_BACKUP_MAX_CHUNKS ||
      Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const key = objectKey(account, "chunk", input.sha256, row.generation);
    await tx
      .insert(historyBackupPendingDeletes)
      .values({ objectKey: key, account })
      .onConflictDoNothing();
    return { existing: null, key, seq: 0, generation: row.generation };
  });
  if (prepared.existing) {
    return {
      chunkId: prepared.existing.chunkId,
      keyId: prepared.existing.keyId,
      seq: prepared.existing.seq,
      size: prepared.existing.size,
      createdAt: prepared.existing.createdAt.toISOString(),
    };
  }
  await store.putObject(prepared.key, bytes);
  const inserted = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const existing = await tx
      .select()
      .from(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
      .limit(1);
    if (existing[0]) return existing[0];
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0];
    if (!row || !row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    if (
      row.chunkCount + 1 > HISTORY_BACKUP_MAX_CHUNKS ||
      Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const seqRows = await tx
      .select({ n: sql<number>`coalesce(max(${historyBackupChunks.seq}), 0)` })
      .from(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.keyId, input.keyId)));
    const seq = Number(seqRows[0]?.n ?? 0) + 1;
    if (row.generation !== prepared.generation) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
    }
    const insertedRows = await tx
      .insert(historyBackupChunks)
      .values({
        account,
        chunkId: input.sha256,
        keyId: input.keyId,
        seq,
        size: bytes.byteLength,
        objectKey: prepared.key,
      })
      .onConflictDoNothing()
      .returning();
    if (!insertedRows[0]) {
      const again = await tx
        .select()
        .from(historyBackupChunks)
        .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
        .limit(1);
      return again[0]!;
    }
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`${historyBackupAccounts.totalBytes} + ${bytes.byteLength}`,
        chunkCount: sql`${historyBackupAccounts.chunkCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
    await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
    return insertedRows[0];
  });
  return {
    chunkId: inserted.chunkId,
    keyId: inserted.keyId,
    seq: inserted.seq,
    size: inserted.size,
    createdAt: inserted.createdAt.toISOString(),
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
    .orderBy(asc(historyBackupChunks.keyId), asc(historyBackupChunks.seq));
  return {
    chunks: rows.map((row) => ({
      chunkId: row.chunkId,
      keyId: row.keyId,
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
    keyId: row.keyId,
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
  const prepared = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    await ensureAccountRow(tx, account);
    const existing = await tx
      .select()
      .from(historyBackupWrappers)
      .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, input.sha256)))
      .limit(1);
    if (existing[0]) return { existing: existing[0], key: existing[0].objectKey, seq: existing[0].seq };
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0]!;
    if (row.wrapperCount >= HISTORY_BACKUP_MAX_WRAPPERS) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    if (Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const key = objectKey(account, "wrapper", input.sha256, row.generation);
    await tx.insert(historyBackupPendingDeletes).values({ objectKey: key, account }).onConflictDoNothing();
    return { existing: null, key, seq: 0, generation: row.generation };
  });
  if (prepared.existing) {
    return {
      wrapperId: prepared.existing.wrapperId,
      seq: prepared.existing.seq,
      size: prepared.existing.size,
      createdAt: prepared.existing.createdAt.toISOString(),
    };
  }
  await store.putObject(prepared.key, bytes);
  const inserted = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const existing = await tx
      .select()
      .from(historyBackupWrappers)
      .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, input.sha256)))
      .limit(1);
    if (existing[0]) return existing[0];
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0];
    if (!row) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is missing");
    if (
      row.wrapperCount >= HISTORY_BACKUP_MAX_WRAPPERS ||
      Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    if (row.generation !== prepared.generation) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
    }
    const seqRows = await tx
      .select({ n: sql<number>`coalesce(max(${historyBackupWrappers.seq}), 0)` })
      .from(historyBackupWrappers)
      .where(eq(historyBackupWrappers.account, account));
    const seq = Number(seqRows[0]?.n ?? 0) + 1;
    const insertedRows = await tx
      .insert(historyBackupWrappers)
      .values({
        account,
        wrapperId: input.sha256,
        seq,
        size: bytes.byteLength,
        objectKey: prepared.key,
      })
      .onConflictDoNothing()
      .returning();
    if (!insertedRows[0]) {
      const again = await tx
        .select()
        .from(historyBackupWrappers)
        .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, input.sha256)))
        .limit(1);
      return again[0]!;
    }
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`${historyBackupAccounts.totalBytes} + ${bytes.byteLength}`,
        wrapperCount: sql`${historyBackupAccounts.wrapperCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
    await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
    return insertedRows[0];
  });
  return {
    wrapperId: inserted.wrapperId,
    seq: inserted.seq,
    size: inserted.size,
    createdAt: inserted.createdAt.toISOString(),
  };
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
    await lockAccount(tx, account);
    const accountRows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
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
    const current = accountRows[0];
    if (current && !current.enabled) {
      await tx
        .update(historyBackupAccounts)
        .set({
          enabled: false,
          generation: current.generation + 1,
          totalBytes: 0,
          chunkCount: 0,
          wrapperCount: 0,
          updatedAt: new Date(),
        })
        .where(eq(historyBackupAccounts.account, account));
    } else if (current) {
      await tx
        .update(historyBackupAccounts)
        .set({
          generation: current.generation + 1,
          totalBytes: 0,
          chunkCount: 0,
          wrapperCount: 0,
          updatedAt: new Date(),
        })
        .where(eq(historyBackupAccounts.account, account));
    }
    return objectKeys;
  });
  void sweepHistoryBackupDeletes(db, store, keys);
}

export async function sweepHistoryBackupDeletes(
  db: Database,
  store: BlobStore,
  only?: string[],
): Promise<void> {
  const now = new Date();
  const rows = only
    ? only.map((objectKey) => ({ objectKey, attempts: 0 }))
    : await db
        .select({
          objectKey: historyBackupPendingDeletes.objectKey,
          attempts: historyBackupPendingDeletes.attempts,
        })
        .from(historyBackupPendingDeletes)
        .where(lte(historyBackupPendingDeletes.nextAttemptAt, now));
  for (const row of rows) {
    try {
      if (await liveObjectKey(db, row.objectKey)) {
        await db.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
        continue;
      }
      await store.deleteObject(row.objectKey);
      await db.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
    } catch (cause) {
      const attempts = row.attempts + 1;
      const delayMs = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 10));
      console.error("history backup sweep failed", row.objectKey, cause);
      if (attempts >= SWEEP_MAX_ATTEMPTS) {
        console.error("history backup sweep giving up", row.objectKey);
      }
      await db
        .update(historyBackupPendingDeletes)
        .set({ attempts, nextAttemptAt: new Date(Date.now() + delayMs) })
        .where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
    }
  }
}

export async function putHistoryBackupWrapKey(
  db: Database,
  account: string,
  deviceId: string,
  wrapPk: string,
  wrapSig: string,
  keyId: string,
): Promise<void> {
  const pk = decodeBase64Url(wrapPk);
  const sig = decodeBase64Url(wrapSig);
  if (!pk || pk.byteLength !== 32) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "wrapPk must be 32 bytes");
  }
  if (!sig || sig.byteLength !== 64) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "wrapSig must be 64 bytes");
  }
  await db
    .insert(historyBackupWrapKeys)
    .values({ account, deviceId, wrapPk, wrapSig, keyId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [historyBackupWrapKeys.account, historyBackupWrapKeys.deviceId],
      set: { wrapPk, wrapSig, keyId, updatedAt: new Date() },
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
  const byId = new Map(keys.map((row) => [row.deviceId, row]));
  return {
    devices: active.map((device) => {
      const row = byId.get(device.deviceId);
      return {
        deviceId: device.deviceId,
        wrapPk: row?.wrapPk ?? null,
        wrapSig: row?.wrapSig ?? null,
        keyId: row?.keyId ?? null,
      };
    }),
  };
}
