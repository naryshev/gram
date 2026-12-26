import { CHUNK_SIZE, isValidLedgerSpan, type LedgerMessage } from "@gram/protocol";
import { concatBytes, copyBytes } from "./bytes.js";
import { LedgerError } from "./errors.js";
import { parseSequenceNumber } from "./sequence.js";
import type { RawChunk } from "./types.js";

/** Incomplete chunk sets are dropped after 5 minutes. §6.1 */
export const CHUNK_REASSEMBLY_TIMEOUT_MS = 5 * 60 * 1000;

/** Hedera SDK default `setMaxChunks`. Readers accept up to this many chunks. */
export const HEDERA_MAX_CHUNKS = 20;
export const HEDERA_MAX_MESSAGE_BYTES = HEDERA_MAX_CHUNKS * CHUNK_SIZE;

interface PendingSet {
  topicId: string;
  total: number;
  firstSeenMs: number;
  chunks: Map<number, RawChunk>;
}

export interface ChunkReassemblerOptions {
  timeoutMs?: number;
  now?: () => number;
  maxChunks?: number;
  maxBytes?: number;
}

function isPositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1;
}

/**
 * Reassemble HCS chunks by `chunk_info.initial_transaction_id`.
 * Tolerates interleaving, duplicates, and out-of-order arrival.
 * A `[firstSeq, lastSeq]` span may contain other messages' chunks, so
 * `lastSeq - firstSeq + 1` is never treated as the chunk count.
 */
export class ChunkReassembler {
  readonly timeoutMs: number;
  readonly maxChunks: number;
  readonly maxBytes: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingSet>();
  private readonly seenSequences = new Set<string>();
  private readonly completed = new Set<string>();

  constructor(options: ChunkReassemblerOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? CHUNK_REASSEMBLY_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.maxChunks = options.maxChunks ?? HEDERA_MAX_CHUNKS;
    this.maxBytes = options.maxBytes ?? HEDERA_MAX_MESSAGE_BYTES;
  }

  pendingCount(): number {
    this.expire();
    return this.pending.size;
  }

  /** Earliest raw sequence still held in an incomplete chunk set. */
  earliestPendingSequence(topicId?: string): number | null {
    this.expire();
    let earliest: number | null = null;
    for (const set of this.pending.values()) {
      if (topicId !== undefined && set.topicId !== topicId) continue;
      for (const part of set.chunks.values()) {
        if (earliest === null || part.sequenceNumber < earliest) {
          earliest = part.sequenceNumber;
        }
      }
    }
    return earliest;
  }

  expire(nowMs = this.now()): RawChunk[][] {
    const dropped: RawChunk[][] = [];
    for (const [id, set] of this.pending) {
      if (nowMs - set.firstSeenMs >= this.timeoutMs) {
        const parts = [...set.chunks.values()];
        dropped.push(parts);
        for (const part of parts) {
          this.seenSequences.delete(`${part.topicId}:${part.sequenceNumber}`);
        }
        this.pending.delete(id);
      }
    }
    return dropped;
  }

  /** Drop bookkeeping for sequences at or below a committed cursor. */
  forgetThrough(topicId: string, sequence: number): void {
    for (const key of this.seenSequences) {
      const split = key.lastIndexOf(":");
      if (split < 0) continue;
      const topic = key.slice(0, split);
      const seq = Number(key.slice(split + 1));
      if (topic === topicId && seq <= sequence) this.seenSequences.delete(key);
    }
  }

  /**
   * Ingest one chunk. Returns a completed `LedgerMessage` when this chunk
   * finishes a set, otherwise `null`. Duplicate sequences and duplicate
   * chunk numbers are ignored. Malformed chunk metadata is ignored so a
   * poison row cannot stall a public topic.
   */
  push(chunk: RawChunk): LedgerMessage | null {
    this.expire();
    if (chunk.ignored === true) return null;
    const sequenceNumber = parseSequenceNumber(chunk.sequenceNumber);
    const seqKey = `${chunk.topicId}:${sequenceNumber}`;
    if (this.seenSequences.has(seqKey)) return null;

    const total = chunk.chunkTotal;
    const number = chunk.chunkNumber;
    if (!isPositiveInt(total) || !isPositiveInt(number) || number > total) return null;
    if (total > this.maxChunks) return null;
    if (chunk.payload.length > this.maxBytes) return null;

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
      return null;
    }

    if (set.chunks.has(number)) {
      this.seenSequences.add(seqKey);
      return null;
    }

    let pendingBytes = chunk.payload.length;
    for (const part of set.chunks.values()) pendingBytes += part.payload.length;
    if (pendingBytes > this.maxBytes) return null;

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

    // Payload is concatenated in chunkNumber order. Sequence identity uses
    // min/max raw HCS numbers because chunks can reach consensus out of order.
    let firstSeq = ordered[0]?.sequenceNumber ?? 0;
    let lastSeq = firstSeq;
    let lastChunk = ordered[0];
    for (const part of ordered) {
      if (part.sequenceNumber < firstSeq) firstSeq = part.sequenceNumber;
      if (part.sequenceNumber > lastSeq) {
        lastSeq = part.sequenceNumber;
        lastChunk = part;
      }
    }
    if (lastChunk === undefined || !isValidLedgerSpan(firstSeq, lastSeq)) {
      throw new LedgerError("invalid_sequence", "reassembled span is not a valid ledger span");
    }

    this.pending.delete(groupId);
    this.completed.add(groupId);

    const message: LedgerMessage = {
      topicId: chunk.topicId,
      firstSeq,
      lastSeq,
      consensusTimestamp: lastChunk.consensusTimestamp,
      payload: concatBytes(ordered.map((part) => part.payload)),
    };
    if (lastChunk.payerAccountId !== undefined) {
      message.payerAccountId = lastChunk.payerAccountId;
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
  const reassembler = new ChunkReassembler({
    timeoutMs: Number.POSITIVE_INFINITY,
    maxChunks: HEDERA_MAX_CHUNKS,
    maxBytes: HEDERA_MAX_MESSAGE_BYTES,
  });
  return reassembler.pushAll(chunks);
}
