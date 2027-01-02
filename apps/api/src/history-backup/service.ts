import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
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
  historyBackupManifestRefs,
  historyBackupObjects,
  historyBackupWrapKeys,
  historyBackupWrappers,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { BlobStore } from "../blobs/store.js";

const NOT_FOUND = "backup object not found";
const SWEEP_MAX_ATTEMPTS = 8;
export const HISTORY_BACKUP_SWEEP_GRACE_MS = 15 * 60 * 1000;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type ObjectKind = "chunk" | "wrapper";
type ObjectRow = typeof historyBackupObjects.$inferSelect;

export type HistoryBackupTestHooks = {
  beforePutObject?: (key: string) => Promise<void>;
  afterPutObject?: (key: string) => Promise<void>;
  beforeSweepDelete?: (key: string) => Promise<void>;
  beforeWrapperCommit?: () => Promise<void>;
  beforeWrapperDelete?: () => Promise<void>;
  beforeManifestCommit?: () => Promise<void>;
};

export const HISTORY_BACKUP_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
/** Sentinel generation that blocks per-chunk DELETE and GC for chunks stored before refs existed. */
export const HISTORY_BACKUP_LEGACY_REF_GENERATION = 0;

let testHooks: HistoryBackupTestHooks = {};

export function setHistoryBackupTestHooks(hooks: HistoryBackupTestHooks): void {
  testHooks = hooks;
}

function objectKey(account: string, kind: ObjectKind, id: string, generation: number, attemptId: string): string {
  return `history-backup/${account}/${kind}/${id}/g${generation}/${attemptId}`;
}

function newAttemptId(): string {
  return randomBytes(8).toString("hex");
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

async function loadAccount(tx: Tx, account: string) {
  const rows = await tx
    .select()
    .from(historyBackupAccounts)
    .where(eq(historyBackupAccounts.account, account))
    .limit(1);
  return rows[0] ?? null;
}

async function liveIndexKey(db: Database | Tx, objectKeyValue: string): Promise<boolean> {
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

async function loadObject(tx: Tx, account: string, key: string, forUpdate = false): Promise<ObjectRow | null> {
  const query = tx
    .select()
    .from(historyBackupObjects)
    .where(and(eq(historyBackupObjects.account, account), eq(historyBackupObjects.objectKey, key)))
    .limit(1);
  const rows = forUpdate ? await query.for("update") : await query;
  return rows[0] ?? null;
}

async function adjustQuota(
  tx: Tx,
  account: string,
  kind: ObjectKind,
  bytes: number,
  count: number,
): Promise<void> {
  if (kind === "chunk") {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`greatest(${historyBackupAccounts.totalBytes} + ${bytes}, 0)`,
        chunkCount: sql`greatest(${historyBackupAccounts.chunkCount} + ${count}, 0)`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
  } else {
    await tx
      .update(historyBackupAccounts)
      .set({
        totalBytes: sql`greatest(${historyBackupAccounts.totalBytes} + ${bytes}, 0)`,
        wrapperCount: sql`greatest(${historyBackupAccounts.wrapperCount} + ${count}, 0)`,
        updatedAt: new Date(),
      })
      .where(eq(historyBackupAccounts.account, account));
  }
}

async function contentObjects(
  tx: Tx,
  account: string,
  kind: ObjectKind,
  contentId: string,
  generation: number,
): Promise<ObjectRow[]> {
  return tx
    .select()
    .from(historyBackupObjects)
    .where(
      and(
        eq(historyBackupObjects.account, account),
        eq(historyBackupObjects.kind, kind),
        eq(historyBackupObjects.contentId, contentId),
        eq(historyBackupObjects.generation, generation),
      ),
    );
}

async function reserveObject(
  tx: Tx,
  input: {
    account: string;
    key: string;
    generation: number;
    kind: ObjectKind;
    size: number;
    attemptId: string;
    contentId: string;
    countQuota: boolean;
  },
): Promise<void> {
  await tx.insert(historyBackupObjects).values({
    account: input.account,
    objectKey: input.key,
    state: "pending",
    generation: input.generation,
    refcount: 1,
    reservedBytes: input.size,
    kind: input.kind,
    attemptId: input.attemptId,
    contentId: input.contentId,
    notBefore: graceDeadline(),
    nextAttemptAt: graceDeadline(),
    attempts: 0,
    updatedAt: new Date(),
  });
  if (input.countQuota) await adjustQuota(tx, input.account, input.kind, input.size, 1);
  else await adjustQuota(tx, input.account, input.kind, input.size, 0);
}

async function releaseReservation(
  tx: Tx,
  account: string,
  key: string,
  generation: number,
  attemptId: string,
): Promise<ObjectRow | null> {
  const row = await loadObject(tx, account, key);
  if (!row) {
    await markDeleting(tx, account, key, generation, key.includes("/wrapper/") ? "wrapper" : "chunk", attemptId);
    return null;
  }
  if (row.generation !== generation) return row;
  const accountRow = await loadAccount(tx, account);
  const current = accountRow?.generation === generation;
  const nextRef = Math.max(row.refcount - 1, 0);
  if (row.state === "live") {
    await tx
      .update(historyBackupObjects)
      .set({ refcount: nextRef, updatedAt: new Date() })
      .where(and(eq(historyBackupObjects.account, account), eq(historyBackupObjects.objectKey, key)));
    return { ...row, refcount: nextRef };
  }
  if (nextRef > 0) {
    await tx
      .update(historyBackupObjects)
      .set({ refcount: nextRef, updatedAt: new Date() })
      .where(and(eq(historyBackupObjects.account, account), eq(historyBackupObjects.objectKey, key)));
    return { ...row, refcount: nextRef };
  }
  await tx
    .insert(historyBackupObjects)
    .values({
      account,
      objectKey: key,
      state: "deleting",
      generation,
      refcount: 0,
      reservedBytes: 0,
      kind: row.kind,
      attemptId: row.attemptId,
      contentId: row.contentId,
      notBefore: new Date(),
      nextAttemptAt: new Date(),
      attempts: 0,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [historyBackupObjects.account, historyBackupObjects.objectKey],
      set: {
        state: "deleting",
        refcount: 0,
        reservedBytes: 0,
        notBefore: new Date(),
        nextAttemptAt: new Date(),
        updatedAt: new Date(),
      },
    });
  if (current && row.reservedBytes > 0) {
    const count = row.kind === "wrapper" ? 0 : -1;
    await adjustQuota(tx, account, row.kind === "wrapper" ? "wrapper" : "chunk", -row.reservedBytes, count);
    if (row.kind === "wrapper") await reconcileWrapperQuota(tx, account);
  }
  return { ...row, state: "deleting", refcount: 0, reservedBytes: 0 };
}

async function markDeleting(
  tx: Tx,
  account: string,
  key: string,
  generation: number,
  kind: ObjectKind,
  attemptId = "legacy",
): Promise<void> {
  await tx
    .insert(historyBackupObjects)
    .values({
      account,
      objectKey: key,
      state: "deleting",
      generation,
      refcount: 0,
      reservedBytes: 0,
      kind,
      attemptId,
      contentId: "",
      notBefore: new Date(),
      nextAttemptAt: new Date(),
      attempts: 0,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [historyBackupObjects.account, historyBackupObjects.objectKey],
      set: {
        state: "deleting",
        refcount: 0,
        reservedBytes: 0,
        notBefore: new Date(),
        nextAttemptAt: new Date(),
        attempts: 0,
        updatedAt: new Date(),
      },
    });
}

async function abortUpload(
  db: Database,
  account: string,
  key: string,
  generation: number,
  attemptId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const row = await loadObject(tx, account, key, true);
    const accountRow = await loadAccount(tx, account);
    if (!row) {
      await markDeleting(tx, account, key, generation, key.includes("/wrapper/") ? "wrapper" : "chunk", attemptId);
      return;
    }
    if (
      row.state !== "pending" ||
      row.generation !== generation ||
      row.attemptId !== attemptId ||
      accountRow?.generation !== generation
    ) {
      return;
    }
    await releaseReservation(tx, account, key, generation, attemptId);
  });
}

async function putObjectWithHooks(store: BlobStore, key: string, bytes: Uint8Array): Promise<void> {
  if (testHooks.beforePutObject) await testHooks.beforePutObject(key);
  await store.putObject(key, bytes);
  if (testHooks.afterPutObject) await testHooks.afterPutObject(key);
}

async function repairLiveObject(
  db: Database,
  store: BlobStore,
  account: string,
  kind: ObjectKind,
  id: string,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const accountRow = await loadAccount(tx, account);
    if (!accountRow?.enabled) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    }
    if (kind === "chunk") {
      const rows = await tx
        .select()
        .from(historyBackupChunks)
        .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, id)))
        .limit(1);
      if (!rows[0] || rows[0].objectKey !== key) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
      }
    } else {
      const rows = await tx
        .select()
        .from(historyBackupWrappers)
        .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.wrapperId, id)))
        .limit(1);
      if (!rows[0] || rows[0].objectKey !== key) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
      }
    }
    const object = await loadObject(tx, account, key, true);
    if (!object || object.state !== "live") {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
    }
    const present = await store.getObject(key);
    if (!present) await store.putObject(key, bytes);
  });
}

function reservationOpen(row: ObjectRow | null, generation: number, now: Date): boolean {
  return Boolean(
    row &&
      row.generation === generation &&
      row.state === "pending" &&
      row.refcount > 0 &&
      row.notBefore > now,
  );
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
    const row = await loadAccount(tx, account);
    if (!row) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is missing");
    if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    const prefix = `history-backup/${account}/chunk/${input.sha256}/g${row.generation}/`;
    const existing = await tx
      .select()
      .from(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
      .limit(1);
    if (existing[0] && existing[0].objectKey.startsWith(prefix)) {
      return { existing: existing[0], key: existing[0].objectKey, generation: row.generation, attemptId: "" };
    }
    const siblings = await contentObjects(tx, account, "chunk", input.sha256, row.generation);
    if (siblings.some((item) => item.state === "deleting")) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup object is being deleted");
    }
    if (
      row.chunkCount + 1 > HISTORY_BACKUP_MAX_CHUNKS ||
      Number(row.totalBytes) + bytes.byteLength > HISTORY_BACKUP_MAX_ACCOUNT_BYTES
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const attemptId = newAttemptId();
    const key = objectKey(account, "chunk", input.sha256, row.generation, attemptId);
    await reserveObject(tx, {
      account,
      key,
      generation: row.generation,
      kind: "chunk",
      size: bytes.byteLength,
      attemptId,
      contentId: input.sha256,
      countQuota: true,
    });
    return { existing: null, key, generation: row.generation, attemptId };
  });
  if (prepared.existing) {
    await repairLiveObject(db, store, account, "chunk", input.sha256, prepared.key, bytes);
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
      const row = await loadAccount(tx, account);
      if (!row || !row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
      if (row.generation !== prepared.generation) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
      }
      const reservation = await loadObject(tx, account, prepared.key, true);
      const existing = await tx
        .select()
        .from(historyBackupChunks)
        .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, input.sha256)))
        .limit(1);
      if (existing[0]) {
        await releaseReservation(tx, account, prepared.key, prepared.generation, prepared.attemptId);
        return existing[0];
      }
      if (
        !reservation ||
        reservation.state !== "pending" ||
        reservation.generation !== prepared.generation ||
        reservation.attemptId !== prepared.attemptId
      ) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup upload reservation expired");
      }
      if (!reservationOpen(reservation, prepared.generation, new Date())) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup upload reservation expired");
      }
      if (reservation.reservedBytes === 0) {
        await adjustQuota(tx, account, "chunk", bytes.byteLength, 1);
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
        await releaseReservation(tx, account, prepared.key, prepared.generation, prepared.attemptId);
        return again[0]!;
      }
      await tx
        .update(historyBackupObjects)
        .set({
          state: "live",
          refcount: 0,
          reservedBytes: 0,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(historyBackupObjects.account, account),
            eq(historyBackupObjects.objectKey, prepared.key),
            eq(historyBackupObjects.attemptId, prepared.attemptId),
          ),
        );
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
    await abortUpload(db, account, prepared.key, prepared.generation, prepared.attemptId);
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

export function isHistoryBackupWrapperSlot(slot: string): boolean {
  return /^(recovery|manifest:[1-9][0-9]{0,8}|[12]:[0-9a-f]{16})$/.test(slot);
}

function manifestGeneration(slot: string): number | null {
  if (!slot.startsWith("manifest:")) return null;
  return Number(slot.slice("manifest:".length));
}

function revisionMatches(header: string | undefined, revision: number): boolean {
  if (!header) return false;
  return header.trim() === `"${revision}"`;
}

async function reconcileWrapperQuota(tx: Tx, account: string): Promise<void> {
  const wrappers = await tx
    .select({ size: historyBackupWrappers.size })
    .from(historyBackupWrappers)
    .where(eq(historyBackupWrappers.account, account));
  const chunks = await tx
    .select({ size: historyBackupChunks.size })
    .from(historyBackupChunks)
    .where(eq(historyBackupChunks.account, account));
  const pending = await tx
    .select({ reservedBytes: historyBackupObjects.reservedBytes, kind: historyBackupObjects.kind })
    .from(historyBackupObjects)
    .where(and(eq(historyBackupObjects.account, account), eq(historyBackupObjects.state, "pending")));
  const wrapperBytes = wrappers.reduce((sum, row) => sum + row.size, 0);
  const chunkBytes = chunks.reduce((sum, row) => sum + row.size, 0);
  const pendingBytes = pending.reduce((sum, row) => sum + row.reservedBytes, 0);
  const pendingChunks = pending.filter((row) => row.kind === "chunk").length;
  await tx
    .update(historyBackupAccounts)
    .set({
      wrapperCount: wrappers.length,
      chunkCount: chunks.length + pendingChunks,
      totalBytes: wrapperBytes + chunkBytes + pendingBytes,
      updatedAt: new Date(),
    })
    .where(eq(historyBackupAccounts.account, account));
}

export async function putHistoryBackupWrapper(
  db: Database,
  store: BlobStore,
  account: string,
  slot: string,
  input: { ciphertext: string; sha256: string; appendChunkIds: string[] },
  precondition: { ifMatch?: string; ifNoneMatch?: string } = {},
) {
  if (!isHistoryBackupWrapperSlot(slot)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "wrapper slot is not valid");
  }
  const bytes = decodeCiphertext(input.ciphertext, input.sha256);
  const prepared = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    await ensureAccountRow(tx, account);
    const row = await loadAccount(tx, account);
    if (!row) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is missing");
    if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
    const manifestGen = manifestGeneration(slot);
    if (manifestGen !== null && manifestGen !== row.generation) {
      throw new HttpError(409, ErrorCode.CONFLICT, "manifest slot is not the current generation");
    }
    if (manifestGen !== null && !Array.isArray(input.appendChunkIds)) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "appendChunkIds is required");
    }
    const existing = await tx
      .select()
      .from(historyBackupWrappers)
      .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.slot, slot)))
      .limit(1);
    if (manifestGen !== null) {
      if (!existing[0]) {
        if (precondition.ifNoneMatch !== "*") {
          throw new HttpError(412, ErrorCode.CONFLICT, "manifest revision does not match");
        }
      } else if (!revisionMatches(precondition.ifMatch, existing[0].revision)) {
        throw new HttpError(412, ErrorCode.CONFLICT, "manifest revision does not match");
      }
    }
    const prefix = `history-backup/${account}/wrapper/${input.sha256}/g${row.generation}/`;
    if (existing[0] && existing[0].wrapperId === input.sha256 && existing[0].objectKey.startsWith(prefix)) {
      return { existing: existing[0], key: existing[0].objectKey, generation: row.generation, attemptId: "" };
    }
    const liveSlots = await tx
      .select({ slot: historyBackupWrappers.slot })
      .from(historyBackupWrappers)
      .where(eq(historyBackupWrappers.account, account));
    const replacing = Boolean(existing[0]);
    const nextBytes =
      Number(row.totalBytes) + bytes.byteLength - (replacing ? existing[0]!.size : 0);
    if (
      (!replacing && liveSlots.length >= HISTORY_BACKUP_MAX_WRAPPERS) ||
      nextBytes > HISTORY_BACKUP_MAX_ACCOUNT_BYTES
    ) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
    }
    const attemptId = newAttemptId();
    const key = objectKey(account, "wrapper", input.sha256, row.generation, attemptId);
    await reserveObject(tx, {
      account,
      key,
      generation: row.generation,
      kind: "wrapper",
      size: bytes.byteLength,
      attemptId,
      contentId: replacing ? `replace:${slot}` : slot,
      countQuota: false,
    });
    return {
      existing: null,
      key,
      generation: row.generation,
      attemptId,
      expectedRevision: existing[0]?.revision ?? 0,
    };
  });
  if (prepared.existing) {
    await repairLiveObject(db, store, account, "wrapper", prepared.existing.wrapperId, prepared.key, bytes);
    return {
      wrapperId: prepared.existing.wrapperId,
      slot,
      seq: prepared.existing.seq,
      size: prepared.existing.size,
      revision: prepared.existing.revision,
      createdAt: prepared.existing.createdAt.toISOString(),
    };
  }
  try {
    await putObjectWithHooks(store, prepared.key, bytes);
    if (testHooks.beforeWrapperCommit) await testHooks.beforeWrapperCommit();
    if (manifestGeneration(slot) !== null && testHooks.beforeManifestCommit) {
      await testHooks.beforeManifestCommit();
    }
    const inserted = await db.transaction(async (tx) => {
      await lockAccount(tx, account);
      const row = await loadAccount(tx, account);
      if (!row) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is missing");
      if (!row.enabled) throw new HttpError(409, ErrorCode.CONFLICT, "history backup is turned off");
      if (row.generation !== prepared.generation) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup changed during upload");
      }
      const reservation = await loadObject(tx, account, prepared.key, true);
      if (
        !reservation ||
        reservation.state !== "pending" ||
        reservation.generation !== prepared.generation ||
        reservation.attemptId !== prepared.attemptId
      ) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup upload reservation expired");
      }
      if (!reservationOpen(reservation, prepared.generation, new Date())) {
        throw new HttpError(409, ErrorCode.CONFLICT, "history backup upload reservation expired");
      }
      const current = await tx
        .select()
        .from(historyBackupWrappers)
        .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.slot, slot)))
        .limit(1);
      if (manifestGeneration(slot) !== null) {
        if (!current[0] && prepared.expectedRevision !== 0) {
          throw new HttpError(412, ErrorCode.CONFLICT, "manifest revision does not match");
        }
        if (current[0] && current[0].revision !== prepared.expectedRevision) {
          throw new HttpError(412, ErrorCode.CONFLICT, "manifest revision does not match");
        }
        for (const chunkId of input.appendChunkIds) {
          const chunks = await tx
            .select()
            .from(historyBackupChunks)
            .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, chunkId)))
            .for("update")
            .limit(1);
          const chunk = chunks[0];
          const object = chunk ? await loadObject(tx, account, chunk.objectKey, true) : null;
          if (!chunk || !object || object.state !== "live" || object.generation !== prepared.generation) {
            throw new HttpError(409, ErrorCode.CONFLICT, "history backup chunk is not live");
          }
        }
      }
      const liveSlots = await tx
        .select({ slot: historyBackupWrappers.slot })
        .from(historyBackupWrappers)
        .where(eq(historyBackupWrappers.account, account));
      if (!current[0] && liveSlots.length >= HISTORY_BACKUP_MAX_WRAPPERS) {
        throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "history backup quota exceeded");
      }
      const seqRows = await tx
        .select({ n: sql<number>`coalesce(max(${historyBackupWrappers.seq}), 0)` })
        .from(historyBackupWrappers)
        .where(eq(historyBackupWrappers.account, account));
      const seq = current[0]?.seq ?? Number(seqRows[0]?.n ?? 0) + 1;
      const revision = (current[0]?.revision ?? 0) + 1;
      if (current[0] && current[0].objectKey !== prepared.key) {
        const previous = await loadObject(tx, account, current[0].objectKey, true);
        if (previous) {
          await markDeleting(tx, account, current[0].objectKey, previous.generation, "wrapper", previous.attemptId);
        }
      }
      await tx
        .insert(historyBackupWrappers)
        .values({
          account,
          slot,
          wrapperId: input.sha256,
          seq,
          size: bytes.byteLength,
          objectKey: prepared.key,
          revision,
        })
        .onConflictDoUpdate({
          target: [historyBackupWrappers.account, historyBackupWrappers.slot],
          set: {
            wrapperId: input.sha256,
            size: bytes.byteLength,
            objectKey: prepared.key,
            revision,
            createdAt: new Date(),
          },
        });
      await tx
        .update(historyBackupObjects)
        .set({ state: "live", refcount: 0, reservedBytes: 0, updatedAt: new Date() })
        .where(
          and(
            eq(historyBackupObjects.account, account),
            eq(historyBackupObjects.objectKey, prepared.key),
            eq(historyBackupObjects.attemptId, prepared.attemptId),
          ),
        );
      if (manifestGeneration(slot) !== null) {
        for (const chunkId of input.appendChunkIds) {
          await tx
            .insert(historyBackupManifestRefs)
            .values({ account, generation: prepared.generation, chunkId })
            .onConflictDoNothing();
        }
      }
      await reconcileWrapperQuota(tx, account);
      const stored = await tx
        .select()
        .from(historyBackupWrappers)
        .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.slot, slot)))
        .limit(1);
      return stored[0]!;
    });
    return {
      wrapperId: inserted.wrapperId,
      slot,
      seq: inserted.seq,
      size: inserted.size,
      revision: inserted.revision,
      createdAt: inserted.createdAt.toISOString(),
    };
  } catch (cause) {
    await abortUpload(db, account, prepared.key, prepared.generation, prepared.attemptId);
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
      slot: row.slot,
      seq: row.seq,
      size: row.size,
      revision: row.revision,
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
    slot: row.slot,
    seq: row.seq,
    size: row.size,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    ciphertext: encodeBase64Url(bytes),
  };
}

export async function deleteHistoryBackupChunk(
  db: Database,
  store: BlobStore,
  account: string,
  chunkId: string,
): Promise<void> {
  const key = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const rows = await tx
      .select()
      .from(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, chunkId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const accountRow = await loadAccount(tx, account);
    const referenced = await tx
      .select({ chunkId: historyBackupManifestRefs.chunkId })
      .from(historyBackupManifestRefs)
      .where(
        and(
          eq(historyBackupManifestRefs.account, account),
          eq(historyBackupManifestRefs.chunkId, chunkId),
          or(
            eq(historyBackupManifestRefs.generation, accountRow?.generation ?? 1),
            eq(historyBackupManifestRefs.generation, HISTORY_BACKUP_LEGACY_REF_GENERATION),
          ),
        ),
      )
      .limit(1);
    if (referenced[0]) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup chunk is referenced by the manifest");
    }
    const object = await loadObject(tx, account, row.objectKey, true);
    if (!object || object.state !== "live") {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup chunk is not live");
    }
    if (Date.now() - row.createdAt.getTime() < HISTORY_BACKUP_ORPHAN_GRACE_MS) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup chunk is inside the orphan grace window");
    }
    await tx
      .delete(historyBackupChunks)
      .where(and(eq(historyBackupChunks.account, account), eq(historyBackupChunks.chunkId, chunkId)));
    if (object) {
      await markDeleting(tx, account, row.objectKey, object.generation, "chunk", object.attemptId);
    }
    await adjustQuota(tx, account, "chunk", -row.size, -1);
    return row.objectKey;
  });
  if (!key) return;
  void sweepHistoryBackupDeletes(db, store, [key]).catch((cause) => {
    console.error("history backup chunk delete sweep failed", cause);
  });
}

export async function deleteHistoryBackupWrapper(
  db: Database,
  store: BlobStore,
  account: string,
  slot: string,
): Promise<void> {
  if (!isHistoryBackupWrapperSlot(slot)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "wrapper slot is not valid");
  }
  if (slot.startsWith("manifest:")) {
    throw new HttpError(409, ErrorCode.CONFLICT, "manifest slots can only be deleted with the backup");
  }
  if (testHooks.beforeWrapperDelete) await testHooks.beforeWrapperDelete();
  const key = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const rows = await tx
      .select()
      .from(historyBackupWrappers)
      .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.slot, slot)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const remaining = await tx
      .select({ slot: historyBackupWrappers.slot })
      .from(historyBackupWrappers)
      .where(eq(historyBackupWrappers.account, account));
    if (remaining.length <= 1) {
      throw new HttpError(409, ErrorCode.CONFLICT, "history backup must keep one wrapper");
    }
    const object = await loadObject(tx, account, row.objectKey, true);
    await tx
      .delete(historyBackupWrappers)
      .where(and(eq(historyBackupWrappers.account, account), eq(historyBackupWrappers.slot, slot)));
    if (object) {
      await markDeleting(tx, account, row.objectKey, object.generation, "wrapper", object.attemptId);
    }
    await reconcileWrapperQuota(tx, account);
    return row.objectKey;
  });
  if (!key) return;
  void sweepHistoryBackupDeletes(db, store, [key]).catch((cause) => {
    console.error("history backup wrapper delete sweep failed", cause);
  });
}

export async function deleteHistoryBackup(db: Database, store: BlobStore, account: string): Promise<void> {
  const keys = await db.transaction(async (tx) => {
    await lockAccount(tx, account);
    const current = await loadAccount(tx, account);
    const objects = await tx
      .select()
      .from(historyBackupObjects)
      .where(eq(historyBackupObjects.account, account));
    if (objects.length > 0) {
      await tx
        .update(historyBackupObjects)
        .set({
          state: "deleting",
          refcount: 0,
          reservedBytes: 0,
          notBefore: new Date(),
          nextAttemptAt: new Date(),
          attempts: 0,
          updatedAt: new Date(),
        })
        .where(eq(historyBackupObjects.account, account));
    }
    await tx.delete(historyBackupChunks).where(eq(historyBackupChunks.account, account));
    await tx.delete(historyBackupManifestRefs).where(eq(historyBackupManifestRefs.account, account));
    await tx.delete(historyBackupWrappers).where(eq(historyBackupWrappers.account, account));
    await tx.delete(historyBackupWrapKeys).where(eq(historyBackupWrapKeys.account, account));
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
    return objects.map((row) => row.objectKey);
  });
  if (keys.length > 0) {
    void sweepHistoryBackupDeletes(db, store, keys).catch((cause) => {
      console.error("history backup delete sweep failed", cause);
    });
  }
}

function sweepable(row: ObjectRow, now: Date): boolean {
  if (row.state === "failed" || row.state === "live") return false;
  if (row.state === "pending" && row.notBefore > now) return false;
  if (row.state === "pending" && row.refcount > 0 && row.notBefore > now) return false;
  return row.state === "deleting" || (row.state === "pending" && row.notBefore <= now);
}

export async function sweepHistoryBackupDeletes(
  db: Database,
  store: BlobStore,
  only?: string[],
): Promise<void> {
  const now = new Date();
  const rows = await db
    .select()
    .from(historyBackupObjects)
    .where(
      and(
        lte(historyBackupObjects.nextAttemptAt, now),
        lt(historyBackupObjects.attempts, SWEEP_MAX_ATTEMPTS),
        or(eq(historyBackupObjects.state, "deleting"), eq(historyBackupObjects.state, "pending")),
        only && only.length > 0 ? inArray(historyBackupObjects.objectKey, only) : sql`true`,
      ),
    );
  const byAccount = new Map<string, ObjectRow[]>();
  for (const row of rows) {
    const list = byAccount.get(row.account) ?? [];
    list.push(row);
    byAccount.set(row.account, list);
  }
  for (const [account, accountRows] of byAccount) {
    const doomed: ObjectRow[] = [];
    await db.transaction(async (tx) => {
      await lockAccount(tx, account);
      for (const queued of accountRows) {
        const row = await loadObject(tx, account, queued.objectKey);
        if (!row || !sweepable(row, now)) continue;
        if (row.state === "pending" && row.refcount > 0 && row.notBefore <= now) {
          await markDeleting(
            tx,
            account,
            row.objectKey,
            row.generation,
            row.kind === "wrapper" ? "wrapper" : "chunk",
            row.attemptId,
          );
          const accountRow = await loadAccount(tx, account);
          if (accountRow?.generation === row.generation && row.reservedBytes > 0) {
            const count = row.kind === "wrapper" ? 0 : -1;
            await adjustQuota(tx, account, row.kind === "wrapper" ? "wrapper" : "chunk", -row.reservedBytes, count);
            if (row.kind === "wrapper") await reconcileWrapperQuota(tx, account);
          }
        }
        const fresh = await loadObject(tx, account, queued.objectKey);
        if (!fresh || fresh.state === "live" || (fresh.state === "pending" && fresh.refcount > 0)) continue;
        if (await liveIndexKey(tx, fresh.objectKey)) continue;
        doomed.push(fresh);
      }
    });
    for (const row of doomed) {
      try {
        if (testHooks.beforeSweepDelete) await testHooks.beforeSweepDelete(row.objectKey);
        await store.deleteObject(row.objectKey);
        await db.transaction(async (tx) => {
          await lockAccount(tx, account);
          const fresh = await loadObject(tx, account, row.objectKey);
          if (!fresh) return;
          if (fresh.state !== "deleting" || fresh.attemptId !== row.attemptId) return;
          if (await liveIndexKey(tx, fresh.objectKey)) return;
          await tx
            .delete(historyBackupObjects)
            .where(
              and(
                eq(historyBackupObjects.account, account),
                eq(historyBackupObjects.objectKey, row.objectKey),
                eq(historyBackupObjects.state, "deleting"),
                eq(historyBackupObjects.attemptId, row.attemptId),
              ),
            );
        });
      } catch (cause) {
        await db.transaction(async (tx) => {
          await lockAccount(tx, account);
          const fresh = await loadObject(tx, account, row.objectKey);
          if (!fresh || fresh.state !== "deleting" || fresh.attemptId !== row.attemptId) return;
          const attempts = fresh.attempts + 1;
          console.error("history backup sweep failed", row.objectKey, cause);
          if (attempts >= SWEEP_MAX_ATTEMPTS) {
            console.error("history backup sweep giving up", row.objectKey);
            const accountRow = await loadAccount(tx, account);
            if (
              accountRow?.generation === fresh.generation &&
              fresh.reservedBytes > 0
            ) {
              await adjustQuota(
                tx,
                account,
                fresh.kind === "wrapper" ? "wrapper" : "chunk",
                -fresh.reservedBytes,
                -1,
              );
            }
            await tx
              .update(historyBackupObjects)
              .set({
                state: "failed",
                attempts,
                refcount: 0,
                reservedBytes: 0,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(historyBackupObjects.account, account),
                  eq(historyBackupObjects.objectKey, row.objectKey),
                  eq(historyBackupObjects.state, "deleting"),
                  eq(historyBackupObjects.attemptId, row.attemptId),
                ),
              );
          } else {
            const delayMs = Math.min(60 * 60 * 1000, 1000 * 2 ** Math.min(attempts, 10));
            await tx
              .update(historyBackupObjects)
              .set({ attempts, nextAttemptAt: new Date(Date.now() + delayMs), updatedAt: new Date() })
              .where(
                and(
                  eq(historyBackupObjects.account, account),
                  eq(historyBackupObjects.objectKey, row.objectKey),
                  eq(historyBackupObjects.state, "deleting"),
                  eq(historyBackupObjects.attemptId, row.attemptId),
                ),
              );
          }
        });
      }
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
