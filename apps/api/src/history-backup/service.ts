import { and, asc, eq, inArray, lt, lte, sql } from "drizzle-orm";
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
export const HISTORY_BACKUP_SWEEP_GRACE_MS = 15 * 60 * 1000;
const GIVE_UP_AT = new Date("9999-01-01T00:00:00.000Z");

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type PendingKind = "chunk" | "wrapper";

export type HistoryBackupTestHooks = {
  beforePutObject?: (key: string) => Promise<void>;
  afterPutObject?: (key: string) => Promise<void>;
};

let testHooks: HistoryBackupTestHooks = {};

export function setHistoryBackupTestHooks(hooks: HistoryBackupTestHooks): void {
  testHooks = hooks;
}

function objectKey(account: string, kind: PendingKind, id: string, generation: number): string {
  return `history-backup/${account}/${kind}/${id}/g${generation}`;
}

function emptyMetadata(): HistoryBackupMetadata {
  return {
    enabled: true,
    totalBytes: 0,
    chunkCount: 0,
    lastBackupAt: null,
    updatedAt: new Date(0).toISOString(),
    generation: 1,
  };
}

async function lockAccount(tx: Tx, account: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:history-backup:" + account}))`);
}

async function ensureAccountRow(tx: Tx, account: string): Promise<void> {
  await tx.insert(historyBackupAccounts).values({ account }).onConflictDoNothing();
}

function graceDeadline(): Date {
  return new Date(Date.now() + HISTORY_BACKUP_SWEEP_GRACE_MS);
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
    generation: row.generation,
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

async function liveObjectKey(db: Database | Tx, objectKeyValue: string): Promise<boolean> {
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

async function reservePending(
  tx: Tx,
  input: {
    account: string;
    key: string;
    kind: PendingKind;
    size: number;
  },
): Promise<boolean> {
  const pending = await tx
    .select()
    .from(historyBackupPendingDeletes)
    .where(eq(historyBackupPendingDeletes.objectKey, input.key))
    .limit(1);
  if (pending[0]?.state === "pending") {
    await tx
      .update(historyBackupPendingDeletes)
      .set({ notBefore: graceDeadline(), nextAttemptAt: graceDeadline() })
      .where(eq(historyBackupPendingDeletes.objectKey, input.key));
    return false;
  }
  await tx
    .insert(historyBackupPendingDeletes)
    .values({
      objectKey: input.key,
      account: input.account,
      state: "pending",
      notBefore: graceDeadline(),
      nextAttemptAt: graceDeadline(),
      size: input.size,
      kind: input.kind,
    })
    .onConflictDoUpdate({
      target: historyBackupPendingDeletes.objectKey,
      set: {
        state: "pending",
        notBefore: graceDeadline(),
        size: input.size,
        kind: input.kind,
        attempts: 0,
        nextAttemptAt: graceDeadline(),
      },
    });
  if (input.kind === "chunk") {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`${historyBackupAccounts.totalBytes} + ${input.size}`,
        chunkCount: sql`${historyBackupAccounts.chunkCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, input.account));
  } else {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`${historyBackupAccounts.totalBytes} + ${input.size}`,
        wrapperCount: sql`${historyBackupAccounts.wrapperCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, input.account));
  }
  return true;
}

async function releaseReservation(
  tx: Tx,
  account: string,
  kind: PendingKind,
  size: number,
): Promise<void> {
  if (kind === "chunk") {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`greatest(${historyBackupAccounts.totalBytes} - ${size}, 0)`,
        chunkCount: sql`greatest(${historyBackupAccounts.chunkCount} - 1, 0)`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
  } else {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`greatest(${historyBackupAccounts.totalBytes} - ${size}, 0)`,
        wrapperCount: sql`greatest(${historyBackupAccounts.wrapperCount} - 1, 0)`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
  }
}

async function markTombstone(tx: Tx, key: string): Promise<void> {
  await tx
    .update(historyBackupPendingDeletes)
    .set({ state: "tombstone", notBefore: new Date(), nextAttemptAt: new Date() })
    .where(eq(historyBackupPendingDeletes.objectKey, key));
}

async function abortUpload(
  db: Database,
  account: string,
  key: string,
  kind: PendingKind,
  size: number,
  reserved: boolean,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    if (await liveObjectKey(tx, key)) return;
    if (reserved) await releaseReservation(tx, account, kind, size);
    await markTombstone(tx, key);
  });
}

async function putObjectWithHooks(store: BlobStore, key: string, bytes: Uint8Array): Promise<void> {
  if (testHooks.beforePutObject) await testHooks.beforePutObject(key);
  await store.putObject(key, bytes);
  if (testHooks.afterPutObject) await testHooks.afterPutObject(key);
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
      return { existing: existing[0], key: existing[0].objectKey, reserved: false, generation: 0 };
    }
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0]!;
    if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    const key = objectKey(account, "chunk", input.sha256, row.generation);
    const inflight = await tx
      .select({ state: historyBackupPendingDeletes.state })
      .from(historyBackupPendingDeletes)
      .where(eq(historyBackupPendingDeletes.objectKey, key))
      .limit(1);
    if (
      inflight[0]?.state !== "pending" &&
      (row.chunkCount + 1 > HISTORY_BACKUP_MAX_CHUNKS ||
        Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES)
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const reserved = await reservePending(tx, {
      account,
      key,
      kind: "chunk",
      size: bytes.byteLength,
    });
    return { existing: null, key, reserved, generation: row.generation };
  });
  if (prepared.existing) {
    const present = await store.getObject(prepared.key);
    if (!present) await store.putObject(prepared.key, bytes);
    return {
      chunkId: prepared.existing.chunkId,
      keyId: prepared.existing.keyId,
      seq: prepared.existing.seq,
      size: prepared.existing.size,
      createdAt: prepared.existing.createdAt.toISOString(),
    };
  }
  try {
    await putObjectWithHooks(store, prepared.key, bytes);
    const inserted = await db.transaction(async (tx) => {
      await lockAccount(tx, account);
      const existing = await tx
        .select()
        .from(historyBackupChunks)
        .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
        .limit(1);
      if (existing[0]) {
        if (prepared.reserved) await releaseReservation(tx, account, "chunk", bytes.byteLength);
        await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
        return existing[0];
      }
      const rows = await tx
        .select()
        .from(historyBackupAccounts)
        .where(eq(historyBackupAccounts.account, account))
        .limit(1);
      const row = rows[0];
      if (!row || !row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
      if (row.generation !== prepared.generation) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
      }
      const seqRows = await tx
        .select({ n: sql<number>`coalesce(max(${historyBackupChunks.seq}), 0)` })
        .from(historyBackupChunks)
        .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.keyId, input.keyId)));
      const seq = Number(seqRows[0]?.n ?? 0) + 1;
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
        if (prepared.reserved) await releaseReservation(tx, account, "chunk", bytes.byteLength);
        await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
        return again[0]!;
      }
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
  } catch (cause) {
    await abortUpload(db, account, prepared.key, "chunk", bytes.byteLength, prepared.reserved);
    throw cause;
  }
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
    if (existing[0]) return { existing: existing[0], key: existing[0].objectKey, reserved: false, generation: 0 };
    const rows = await tx
      .select()
      .from(historyBackupAccounts)
      .where(eq(historyBackupAccounts.account, account))
      .limit(1);
    const row = rows[0]!;
    if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    const key = objectKey(account, "wrapper", input.sha256, row.generation);
    const inflight = await tx
      .select({ state: historyBackupPendingDeletes.state })
      .from(historyBackupPendingDeletes)
      .where(eq(historyBackupPendingDeletes.objectKey, key))
      .limit(1);
    if (
      inflight[0]?.state !== "pending" &&
      (row.wrapperCount >= HISTORY_BACKUP_MAX_WRAPPERS ||
        Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES)
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const reserved = await reservePending(tx, {
      account,
      key,
      kind: "wrapper",
      size: bytes.byteLength,
    });
    return { existing: null, key, reserved, generation: row.generation };
  });
  if (prepared.existing) {
    const present = await store.getObject(prepared.key);
    if (!present) await store.putObject(prepared.key, bytes);
    return {
      wrapperId: prepared.existing.wrapperId,
      seq: prepared.existing.seq,
      size: prepared.existing.size,
      createdAt: prepared.existing.createdAt.toISOString(),
    };
  }
  try {
    await putObjectWithHooks(store, prepared.key, bytes);
    const inserted = await db.transaction(async (tx) => {
      await lockAccount(tx, account);
      const existing = await tx
        .select()
        .from(historyBackupWrappers)
        .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, input.sha256)))
        .limit(1);
      if (existing[0]) {
        if (prepared.reserved) await releaseReservation(tx, account, "wrapper", bytes.byteLength);
        await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
        return existing[0];
      }
      const rows = await tx
        .select()
        .from(historyBackupAccounts)
        .where(eq(historyBackupAccounts.account, account))
        .limit(1);
      const row = rows[0];
      if (!row) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is missing");
      if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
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
        if (prepared.reserved) await releaseReservation(tx, account, "wrapper", bytes.byteLength);
        await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
        return again[0]!;
      }
      await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, prepared.key));
      return insertedRows[0];
    });
    return {
      wrapperId: inserted.wrapperId,
      seq: inserted.seq,
      size: inserted.size,
      createdAt: inserted.createdAt.toISOString(),
    };
  } catch (cause) {
    await abortUpload(db, account, prepared.key, "wrapper", bytes.byteLength, prepared.reserved);
    throw cause;
  }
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
      .select({ objectKey: historyBackupChunks.objectKey, size: historyBackupChunks.size })
      .from(historyBackupChunks)
      .where(eq(historyBackupChunks.account, account));
    const wrappers = await tx
      .select({ objectKey: historyBackupWrappers.objectKey, size: historyBackupWrappers.size })
      .from(historyBackupWrappers)
      .where(eq(historyBackupWrappers.account, account));
    const pending = await tx
      .select()
      .from(historyBackupPendingDeletes)
      .where(eq(historyBackupPendingDeletes.account, account));
    const tombstones = [
      ...chunks.map((row) => ({ objectKey: row.objectKey, size: row.size, kind: "chunk" as const })),
      ...wrappers.map((row) => ({ objectKey: row.objectKey, size: row.size, kind: "wrapper" as const })),
      ...pending.map((row) => ({
        objectKey: row.objectKey,
        size: row.size,
        kind: (row.kind === "wrapper" ? "wrapper" : "chunk") as PendingKind,
      })),
    ];
    const seen = new Set<string>();
    const unique = tombstones.filter((row) => {
      if (seen.has(row.objectKey)) return false;
      seen.add(row.objectKey);
      return true;
    });
    if (unique.length > 0) {
      await tx
        .insert(historyBackupPendingDeletes)
        .values(
          unique.map((row) => ({
            objectKey: row.objectKey,
            account,
            state: "tombstone",
            notBefore: new Date(),
            nextAttemptAt: new Date(),
            size: row.size,
            kind: row.kind,
          })),
        )
        .onConflictDoUpdate({
          target: historyBackupPendingDeletes.objectKey,
          set: {
            state: "tombstone",
            notBefore: new Date(),
            nextAttemptAt: new Date(),
          },
        });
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
    return unique.map((row) => row.objectKey);
  });
  if (keys.length > 0) {
    void sweepHistoryBackupDeletes(db, store, keys).catch((cause) => {
      console.error("history backup delete sweep failed", cause);
    });
  }
}

export async function sweepHistoryBackupDeletes(
  db: Database,
  store: BlobStore,
  only?: string[],
): Promise<void> {
  const now = new Date();
  const rows = await db
    .select()
    .from(historyBackupPendingDeletes)
    .where(
      and(
        lte(historyBackupPendingDeletes.nextAttemptAt, now),
        lt(historyBackupPendingDeletes.attempts, SWEEP_MAX_ATTEMPTS),
        only && only.length > 0 ? inArray(historyBackupPendingDeletes.objectKey, only) : sql`true`,
      ),
    );
  const byAccount = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byAccount.get(row.account) ?? [];
    list.push(row);
    byAccount.set(row.account, list);
  }
  for (const [account, accountRows] of byAccount) {
    await db.transaction(async (tx) => {
      await lockAccount(tx, account);
      for (const queued of accountRows) {
        const currentRows = await tx
          .select()
          .from(historyBackupPendingDeletes)
          .where(eq(historyBackupPendingDeletes.objectKey, queued.objectKey))
          .limit(1);
        const row = currentRows[0];
        if (!row) continue;
        if (row.attempts >= SWEEP_MAX_ATTEMPTS) continue;
        if (row.state === "pending" && row.notBefore > now) continue;
        if (await liveObjectKey(tx, row.objectKey)) {
          await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
          continue;
        }
        try {
          await store.deleteObject(row.objectKey);
          if (row.state === "pending") {
            await releaseReservation(tx, account, row.kind === "wrapper" ? "wrapper" : "chunk", row.size);
          }
          await tx.delete(historyBackupPendingDeletes).where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
        } catch (cause) {
          const attempts = row.attempts + 1;
          console.error("history backup sweep failed", row.objectKey, cause);
          if (attempts >= SWEEP_MAX_ATTEMPTS) {
            console.error("history backup sweep giving up", row.objectKey);
            await tx
              .update(historyBackupPendingDeletes)
              .set({ attempts, nextAttemptAt: GIVE_UP_AT })
              .where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
          } else {
            const delayMs = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 10));
            await tx
              .update(historyBackupPendingDeletes)
              .set({ attempts, nextAttemptAt: new Date(Date.now() + delayMs) })
              .where(eq(historyBackupPendingDeletes.objectKey, row.objectKey));
          }
        }
      }
    });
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
  await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    await tx
      .insert(historyBackupWrapKeys)
      .values({ account, deviceId, wrapPk, wrapSig, keyId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [historyBackupWrapKeys.account, historyBackupWrapKeys.deviceId],
        set: { wrapPk, wrapSig, keyId, updatedAt: new Date() },
      });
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
