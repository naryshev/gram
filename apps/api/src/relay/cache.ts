import { and, asc, eq, gt } from "drizzle-orm";
import { reassembleChunks, type RawChunk } from "@gram/ledger";
import { encodeBase64Url, type LedgerMessage } from "@gram/protocol";
import type { Database } from "../db/client.js";
import { hcsCache } from "../db/schema.js";
import type { HcsRelay } from "./types.js";

export async function cacheChunks(db: Database, chunks: readonly RawChunk[]): Promise<void> {
  if (chunks.length === 0) return;
  await db
    .insert(hcsCache)
    .values(
      chunks.map((chunk) => ({
        topicId: chunk.topicId,
        sequence: chunk.sequenceNumber,
        consensusTs: chunk.consensusTimestamp,
        payload: chunk.payload,
      })),
    )
    .onConflictDoNothing();
}

export async function backfillTopic(
  db: Database,
  relay: HcsRelay,
  topicId: string,
): Promise<RawChunk[]> {
  const existing = await db
    .select({ sequence: hcsCache.sequence })
    .from(hcsCache)
    .where(eq(hcsCache.topicId, topicId))
    .orderBy(asc(hcsCache.sequence));
  const after = existing[existing.length - 1]?.sequence ?? 0;
  const fetched = await relay.getChunks(topicId, { afterSequence: after, limit: 100 });
  rememberChunks(fetched);
  await cacheChunks(db, fetched);
  return fetched;
}

export async function loadCachedChunks(
  db: Database,
  topicId: string,
  after: number,
): Promise<RawChunk[]> {
  const rows = await db
    .select()
    .from(hcsCache)
    .where(and(eq(hcsCache.topicId, topicId), gt(hcsCache.sequence, after)))
    .orderBy(asc(hcsCache.sequence));
  return rows.map((row) => ({
    topicId: row.topicId,
    sequenceNumber: row.sequence,
    consensusTimestamp: row.consensusTs,
    payload: row.payload,
    initialTransactionId: `${row.topicId}:${row.sequence}`,
    chunkNumber: 1,
    chunkTotal: 1,
  }));
}

/**
 * Cache stores one row per raw chunk. FakeLedger and Hedera both write chunk
 * metadata into the in-memory/mirror path; for cache-only reads we reassemble
 * using stored payloads as independent messages when chunk_info is absent.
 * After a submit we persist the live chunks (with real chunk_info) by also
 * keeping an in-process chunk index.
 */
const chunkIndex = new Map<string, RawChunk[]>();

export function rememberChunks(chunks: readonly RawChunk[]): void {
  for (const chunk of chunks) {
    const list = chunkIndex.get(chunk.topicId) ?? [];
    if (!list.some((item) => item.sequenceNumber === chunk.sequenceNumber)) {
      list.push(chunk);
      list.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
    }
    chunkIndex.set(chunk.topicId, list);
  }
}

export function indexedChunks(topicId: string, after: number): RawChunk[] {
  return (chunkIndex.get(topicId) ?? []).filter((chunk) => chunk.sequenceNumber > after);
}

export function resetChunkIndex(): void {
  chunkIndex.clear();
}

export async function persistSubmit(
  db: Database,
  relay: HcsRelay,
  topicId: string,
  firstSeq: number,
  lastSeq: number,
): Promise<RawChunk[]> {
  const chunks = await relay.getChunks(topicId, {
    afterSequence: Math.max(0, firstSeq - 1),
    limit: Math.max(1, lastSeq - firstSeq + 8),
  });
  const span = chunks.filter(
    (chunk) => chunk.sequenceNumber >= firstSeq && chunk.sequenceNumber <= lastSeq,
  );
  const stored = span.length > 0 ? span : chunks;
  rememberChunks(stored);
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
