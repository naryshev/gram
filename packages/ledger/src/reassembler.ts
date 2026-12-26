import { isValidLedgerSpan, type LedgerMessage } from "@gram/protocol";
import { concatBytes, copyBytes } from "./bytes.js";
import { LedgerError } from "./errors.js";
import { parseSequenceNumber } from "./sequence.js";
import type { RawChunk } from "./types.js";

/** Incomplete chunk sets are dropped after 5 minutes. §6.1 */
export const CHUNK_REASSEMBLY_TIMEOUT_MS = 5 * 60 * 1000;

interface PendingSet {
  topicId: string;
  total: number;
  firstSeenMs: number;
  chunks: Map<number, RawChunk>;
}

export interface ChunkReassemblerOptions {
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Reassemble HCS chunks by `chunk_info.initial_transaction_id`.
 * Tolerates interleaving, duplicates, and out-of-order arrival.
 * A `[firstSeq, lastSeq]` span may contain other messages' chunks, so
 * `lastSeq - firstSeq + 1` is never treated as the chunk count.
 */
export class ChunkReassembler {
  readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingSet>();
  private readonly seenSequences = new Set<string>();
  private readonly completed = new Set<string>();

  constructor(options: ChunkReassemblerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CHUNK_REASSEMBLY_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  pendingCount(): number {
    this.expire();
    return this.pending.size;
  }

  expire(nowMs = this.now()): RawChunk[][] {
    const dropped: RawChunk[][] = [];
    for (const [id, set] of this.pending) {
      if (nowMs - set.firstSeenMs >= this.timeoutMs) {
        dropped.push([...set.chunks.values()]);
        this.pending.delete(id);
      }
    }
    return dropped;
  }

  /**
   * Ingest one chunk. Returns a completed `LedgerMessage` when this chunk
   * finishes a set, otherwise `null`. Duplicate sequences and duplicate
   * chunk numbers are ignored.
   */
  push(chunk: RawChunk): LedgerMessage | null {
    this.expire();
    const sequenceNumber = parseSequenceNumber(chunk.sequenceNumber);
    const seqKey = `${chunk.topicId}:${sequenceNumber}`;
    if (this.seenSequences.has(seqKey)) return null;

    const total = chunk.chunkTotal;
    const number = chunk.chunkNumber;
    if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(number) || number < 1) {
      throw new LedgerError("malformed", "chunk_info.number and total must be positive integers");
    }
    if (number > total) {
      throw new LedgerError("malformed", "chunk_info.number exceeds chunk_info.total");
    }

    const groupId = `${chunk.topicId}:${chunk.initialTransactionId}`;
    if (this.completed.has(groupId)) {
      this.seenSequences.add(seqKey);
      return null;
    }

    let set = this.pending.get(groupId);
    if (set === undefined) {
      set = {
        topicId: chunk.topicId,
        total,
        firstSeenMs: this.now(),
        chunks: new Map(),
      };
      this.pending.set(groupId, set);
    } else if (set.total !== total) {
      throw new LedgerError("malformed", "chunk_info.total changed within a chunk set");
    }

    if (set.chunks.has(number)) {
      this.seenSequences.add(seqKey);
      return null;
    }

    set.chunks.set(number, {
      ...chunk,
      sequenceNumber,
      payload: copyBytes(chunk.payload),
    });
    this.seenSequences.add(seqKey);

    if (set.chunks.size !== set.total) return null;
    for (let i = 1; i <= set.total; i++) {
      if (!set.chunks.has(i)) return null;
    }

    const ordered: RawChunk[] = [];
    for (let i = 1; i <= set.total; i++) {
      const part = set.chunks.get(i);
      if (part === undefined) return null;
      ordered.push(part);
    }

    const first = ordered[0];
    const last = ordered[ordered.length - 1];
    if (first === undefined || last === undefined) return null;

    // firstSeq / lastSeq are this message's first and last chunk sequences.
    // Other messages may sit inside the span; do not use span length as count.
    const firstSeq = first.sequenceNumber;
    const lastSeq = last.sequenceNumber;
    if (!isValidLedgerSpan(firstSeq, lastSeq)) {
      throw new LedgerError("invalid_sequence", "reassembled span is not a valid ledger span");
    }

    this.pending.delete(groupId);
    this.completed.add(groupId);

    const message: LedgerMessage = {
      topicId: chunk.topicId,
      firstSeq,
      lastSeq,
      consensusTimestamp: last.consensusTimestamp,
      payload: concatBytes(ordered.map((part) => part.payload)),
    };
    if (last.payerAccountId !== undefined) {
      message.payerAccountId = last.payerAccountId;
    }
    return message;
  }

  /** Push many chunks and collect every message that completes. */
  pushAll(chunks: readonly RawChunk[]): LedgerMessage[] {
    const messages: LedgerMessage[] = [];
    for (const chunk of chunks) {
      const message = this.push(chunk);
      if (message !== null) messages.push(message);
    }
    return messages.sort((left, right) => left.lastSeq - right.lastSeq);
  }
}

/** Snapshot reassembly of a finite chunk list. Incomplete sets are omitted. */
export function reassembleChunks(chunks: readonly RawChunk[]): LedgerMessage[] {
  const reassembler = new ChunkReassembler({ timeoutMs: Number.POSITIVE_INFINITY });
  return reassembler.pushAll(chunks);
}
