import type { LedgerMessage, TopicId } from "@gram/protocol";
import { contiguousCursor, detectSequenceGapRanges, type SequenceGapRange } from "./gaps.js";
import { parseTopicId } from "./ids.js";
import { ChunkReassembler } from "./reassembler.js";
import { parseSequenceNumber } from "./sequence.js";
import type { ChunkQuery, ChunkReader, RawChunk } from "./types.js";

export interface WatchOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  signal?: AbortSignal;
}

export interface SyncResult {
  messages: LedgerMessage[];
  chunks: RawChunk[];
  cursor: number;
  gaps: SequenceGapRange[];
}

function pruneKnown(known: Map<number, RawChunk>, cursor: number): void {
  for (const seq of known.keys()) {
    if (seq <= cursor) known.delete(seq);
  }
}

/**
 * One gap-detect + backfill cycle over raw chunk sequences.
 * Mirror (or FakeLedger) is authoritative. Incomplete reassembly waits.
 * Malformed rows occupy their sequence so the cursor can advance past them.
 */
export async function syncTopic(
  reader: ChunkReader,
  topicId: TopicId,
  afterSequence: number,
  reassembler: ChunkReassembler,
  known: Map<number, RawChunk> = new Map(),
): Promise<SyncResult> {
  const topic = parseTopicId(topicId);
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("afterSequence must be a safe integer >= 0");
  }

  const ingest = async (query: ChunkQuery): Promise<void> => {
    const page = await reader.getChunks(topic, query);
    for (const chunk of page) {
      const seq = parseSequenceNumber(chunk.sequenceNumber);
      if (!known.has(seq)) known.set(seq, chunk);
    }
  };

  const dropped = reassembler.expire();
  let cursorFloor = afterSequence;
  for (const parts of dropped) {
    for (const part of parts) {
      if (part.topicId !== topic) continue;
      const rewindTo = part.sequenceNumber - 1;
      if (rewindTo < cursorFloor) cursorFloor = Math.max(0, rewindTo);
    }
  }

  await ingest({ afterSequence: cursorFloor });

  let sequences = [...known.keys()];
  let gaps = detectSequenceGapRanges(sequences, cursorFloor);
  if (gaps.length > 0) {
    for (const range of gaps) {
      await ingest({
        afterSequence: range.start - 1,
        untilSequence: range.end,
      });
    }
    sequences = [...known.keys()];
    gaps = detectSequenceGapRanges(sequences, cursorFloor);
  }

  const contiguous = contiguousCursor(sequences, cursorFloor);
  const ready: RawChunk[] = [];
  for (let seq = cursorFloor + 1; seq <= contiguous; seq++) {
    const chunk = known.get(seq);
    if (chunk !== undefined) ready.push(chunk);
  }
  ready.sort((left, right) => left.sequenceNumber - right.sequenceNumber);

  const messages = reassembler.pushAll(ready.filter((chunk) => chunk.ignored !== true));
  const pendingEarliest = reassembler.earliestPendingSequence(topic);
  // Hold the committed cursor below any still-incomplete set so a later
  // expire()+backfill can re-read those chunks. A permanent hole already
  // stalls contiguousCursor; this does not add a tighter spin loop.
  const cursor =
    pendingEarliest === null ? contiguous : Math.min(contiguous, Math.max(0, pendingEarliest - 1));
  pruneKnown(known, cursor);
  reassembler.forgetThrough(topic, cursor);
  return { messages, chunks: ready, cursor, gaps };
}

export function watchTopic(
  reader: ChunkReader,
  topicId: TopicId,
  from: { afterSequence: number },
  cb: (m: LedgerMessage) => void,
  options: WatchOptions = {},
): () => void {
  const topic = parseTopicId(topicId);
  let afterSequence = from.afterSequence;
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("afterSequence must be a safe integer >= 0");
  }

  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const reassembler = new ChunkReassembler({
    timeoutMs: options.timeoutMs,
    now: options.now,
  });
  const known = new Map<number, RawChunk>();
  const delivered = new Set<number>();
  let stopped = false;
  let handle: unknown;
  let inFlight = false;
  let gapBackoff = pollIntervalMs;

  const emit = (messages: LedgerMessage[]): void => {
    const ordered = [...messages].sort((left, right) => left.lastSeq - right.lastSeq);
    for (const message of ordered) {
      if (delivered.has(message.lastSeq)) continue;
      delivered.add(message.lastSeq);
      cb(message);
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    if (options.signal?.aborted) {
      stopped = true;
      return;
    }
    inFlight = true;
    try {
      const result = await syncTopic(reader, topic, afterSequence, reassembler, known);
      emit(result.messages);
      afterSequence = result.cursor;
      gapBackoff = result.gaps.length > 0 ? Math.min(gapBackoff * 2, 10_000) : pollIntervalMs;
    } catch {
      gapBackoff = Math.min(gapBackoff * 2, 10_000);
    } finally {
      inFlight = false;
      if (!stopped) handle = schedule(() => void tick(), gapBackoff);
    }
  };

  handle = schedule(() => void tick(), 0);

  return () => {
    stopped = true;
    if (handle !== undefined) cancel(handle);
  };
}
