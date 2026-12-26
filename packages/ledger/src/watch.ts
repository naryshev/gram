import type { LedgerMessage, TopicId } from "@gram/protocol";
import { contiguousCursor, detectSequenceGaps } from "./gaps.js";
import { parseTopicId } from "./ids.js";
import { ChunkReassembler } from "./reassembler.js";
import { parseSequenceNumber } from "./sequence.js";
import type { ChunkReader, RawChunk } from "./types.js";

export interface WatchOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface SyncResult {
  messages: LedgerMessage[];
  chunks: RawChunk[];
  cursor: number;
  gaps: number[];
}

/**
 * One gap-detect + backfill cycle over raw chunk sequences.
 * Mirror (or FakeLedger) is authoritative. Incomplete reassembly waits.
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

  const ingest = async (after: number): Promise<void> => {
    const page = await reader.getChunks(topic, { afterSequence: after });
    for (const chunk of page) {
      const seq = parseSequenceNumber(chunk.sequenceNumber);
      if (!known.has(seq)) known.set(seq, chunk);
    }
  };

  await ingest(afterSequence);

  let sequences = [...known.keys()];
  let gaps = detectSequenceGaps(sequences, afterSequence);
  if (gaps.length > 0) {
    // Backfill from the last contiguous cursor; the hole may have been a drop.
    await ingest(afterSequence);
    sequences = [...known.keys()];
    gaps = detectSequenceGaps(sequences, afterSequence);
  }

  const cursor = contiguousCursor(sequences, afterSequence);
  const ready: RawChunk[] = [];
  for (let seq = afterSequence + 1; seq <= cursor; seq++) {
    const chunk = known.get(seq);
    if (chunk !== undefined) ready.push(chunk);
  }
  ready.sort((left, right) => left.sequenceNumber - right.sequenceNumber);

  const messages = reassembler.pushAll(ready);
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
    inFlight = true;
    try {
      const result = await syncTopic(reader, topic, afterSequence, reassembler, known);
      emit(result.messages);
      afterSequence = result.cursor;
    } catch {
      // Polling continues; the next cycle retries the same cursor.
    } finally {
      inFlight = false;
      if (!stopped) handle = schedule(() => void tick(), pollIntervalMs);
    }
  };

  handle = schedule(() => void tick(), 0);

  return () => {
    stopped = true;
    if (handle !== undefined) cancel(handle);
  };
}
