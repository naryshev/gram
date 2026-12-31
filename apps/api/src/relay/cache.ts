import { and, asc, desc, eq, gt } from "drizzle-orm";
import { reassembleChunks, type RawChunk } from "@gram/ledger";
import { encodeBase64Url, type LedgerMessage } from "@gram/protocol";
import type { Database, DbExecutor } from "../db/client.js";
import { hcsCache } from "../db/schema.js";
import type { HcsRelay } from "./types.js";

export async function cacheChunks(db: DbExecutor, chunks: readonly RawChunk[]): Promise<void> {
  if (chunks.length === 0) return;
  await db
    .insert(hcsCache)
    .values(
      chunks.map((chunk) => ({
        topicId: chunk.topicId,
        sequence: chunk.sequenceNumber,
        consensusTs: chunk.consensusTimestamp,
        payload: chunk.payload,
        initialTransactionId: chunk.initialTransactionId,
        chunkNumber: chunk.chunkNumber,
        chunkTotal: chunk.chunkTotal,
        payerAccountId: chunk.payerAccountId ?? null,
      })),
    )
    .onConflictDoNothing();
}

export async function backfillTopic(
  db: Database,
  relay: HcsRelay,
  topicId: string,
): Promise<RawChunk[]> {
  if (relay.persistsToCache) return [];
  const latest = await db
    .select({ sequence: hcsCache.sequence })
    .from(hcsCache)
    .where(eq(hcsCache.topicId, topicId))
    .orderBy(desc(hcsCache.sequence))
    .limit(1);
  const after = latest[0]?.sequence ?? 0;
  const fetched = await relay.getChunks(topicId, { afterSequence: after, limit: 100 });
  await cacheChunks(db, fetched);
  return fetched;
}

export async function loadCachedChunks(
  db: Database,
  topicId: string,
  after: number,
  maxChunks?: number,
): Promise<RawChunk[]> {
  const baseQuery = db
    .select()
    .from(hcsCache)
    .where(and(eq(hcsCache.topicId, topicId), gt(hcsCache.sequence, after)))
    .orderBy(asc(hcsCache.sequence));
  const rows = maxChunks !== undefined ? await baseQuery.limit(maxChunks) : await baseQuery;
  return rows.map((row) => ({
    topicId: row.topicId,
    sequenceNumber: row.sequence,
    consensusTimestamp: row.consensusTs,
    payload: row.payload,
    payerAccountId: row.payerAccountId ?? undefined,
    initialTransactionId: row.initialTransactionId || `${row.topicId}:${row.sequence}`,
    chunkNumber: row.chunkNumber,
    chunkTotal: row.chunkTotal,
  }));
}

export function resetChunkIndex(): void {
  // Kept for test setup compatibility. Message reads now come from Postgres.
}

export async function persistSubmit(
  db: DbExecutor,
  relay: HcsRelay,
  topicId: string,
  firstSeq: number,
  lastSeq: number,
): Promise<RawChunk[]> {
  if (relay.persistsToCache) return [];
  const chunks = await relay.getChunks(topicId, {
    afterSequence: Math.max(0, firstSeq - 1),
    limit: Math.max(1, lastSeq - firstSeq + 8),
  });
  const span = chunks.filter(
    (chunk) => chunk.sequenceNumber >= firstSeq && chunk.sequenceNumber <= lastSeq,
  );
  const stored = span.length > 0 ? span : chunks;
  await cacheChunks(db, stored);
  return stored;
}

export function reassembleAfter(chunks: readonly RawChunk[], after: number, limit: number): LedgerMessage[] {
  const messages = reassembleChunks(chunks).filter((message) => message.firstSeq > after);
  return messages.slice(0, limit);
}

export function encodeMessages(messages: readonly LedgerMessage[]) {
  return messages.map((message) => ({
    firstSeq: message.firstSeq,
    lastSeq: message.lastSeq,
    consensusTimestamp: message.consensusTimestamp,
    payload: encodeBase64Url(message.payload),
  }));
}
