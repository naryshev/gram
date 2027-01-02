import type { AccountId, Bytes, LedgerMessage, TopicId } from "@gram/protocol";
import { CHUNK_SIZE, MAX_CHUNKS } from "@gram/protocol";
import { compareConsensusTimestamp, copyBytes } from "./bytes.js";
import { LedgerError } from "./errors.js";
import { splitChunks } from "./framing.js";
import { parseAccountId, parseTopicId } from "./ids.js";
import { reassembleChunks } from "./reassembler.js";
import { parseSequenceNumber } from "./sequence.js";
import type {
  AccountKey,
  ChunkQuery,
  ChunkReader,
  HederaSubmitter,
  MirrorReader,
  RawChunk,
} from "./types.js";
import { watchTopic, type WatchOptions } from "./watch.js";

export interface FakeLedgerOptions {
  /** When true, `getChunks` returns rows out of consensus order. */
  reorder?: boolean;
  /** Duplicate every visible chunk in `getChunks`. */
  duplicate?: boolean;
  /** Hide this fraction of chunks from readers (0–1). Deterministic by sequence. */
  dropRate?: number;
  payerAccountId?: AccountId;
  chunkSize?: number;
  maxChunks?: number;
  watch?: WatchOptions;
  now?: () => number;
  /** Use wall-clock consensus timestamps so live clients can verify bindings. */
  wallClock?: boolean;
}

interface TopicState {
  nextSequence: number;
  chunks: RawChunk[];
}

/**
 * Deterministic in-memory HCS + mirror. Sequence numbers are raw per-chunk
 * HCS sequences so gap detection can run before reassembly. `messageId` is
 * `lastSeq`.
 */
export class FakeLedger implements MirrorReader, HederaSubmitter, ChunkReader {
  private readonly topics = new Map<string, TopicState>();
  private readonly keys = new Map<string, AccountKey>();
  private readonly hidden = new Map<string, Set<number>>();
  private nextTopic = 1000;
  private clockSeconds = 1_700_000_000;
  private clockNanos = 1;
  private txCounter = 1;
  private reorder: boolean;
  private duplicate: boolean;
  private dropRate: number;
  private readonly payerAccountId: AccountId;
  private readonly chunkSize: number;
  private readonly maxChunks: number;
  private readonly watchOptions: WatchOptions;
  private readonly now: () => number;

  constructor(options: FakeLedgerOptions = {}) {
    this.reorder = options.reorder ?? false;
    this.duplicate = options.duplicate ?? false;
    this.dropRate = options.dropRate ?? 0;
    this.payerAccountId = options.payerAccountId ?? "0.0.2";
    this.chunkSize = options.chunkSize ?? CHUNK_SIZE;
    this.maxChunks = options.maxChunks ?? MAX_CHUNKS;
    this.watchOptions = options.watch ?? { pollIntervalMs: 5 };
    this.now = options.now ?? (() => Date.now());
    if (options.wallClock) {
      this.clockSeconds = Math.floor(this.now() / 1000);
    }
  }

  setAccountKey(account: AccountId, key: AccountKey): void {
    this.keys.set(parseAccountId(account), key);
  }

  setReorder(reorder: boolean): void {
    this.reorder = reorder;
  }

  setDuplicate(duplicate: boolean): void {
    this.duplicate = duplicate;
  }

  setDropRate(rate: number): void {
    if (rate < 0 || rate > 1) throw new LedgerError("malformed", "dropRate must be in 0…1");
    this.dropRate = rate;
  }

  /** Hide a raw sequence from readers. The chunk stays on the ledger for backfill. */
  dropSequence(topicId: TopicId, sequence: number): void {
    const topic = parseTopicId(topicId);
    const seq = parseSequenceNumber(sequence);
    const set = this.hidden.get(topic) ?? new Set<number>();
    set.add(seq);
    this.hidden.set(topic, set);
  }

  revealSequence(topicId: TopicId, sequence: number): void {
    this.hidden.get(parseTopicId(topicId))?.delete(parseSequenceNumber(sequence));
  }

  revealAll(topicId: TopicId): void {
    this.hidden.delete(parseTopicId(topicId));
  }

  /**
   * Skip the next `count` sequence numbers so readers observe a permanent hole.
   * The skipped numbers are never assigned.
   */
  skipSequences(topicId: TopicId, count: number): void {
    const topic = this.requireTopic(parseTopicId(topicId));
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new LedgerError("malformed", "count must be a positive safe integer");
    }
    topic.nextSequence += count;
  }

  /** All committed chunks, including ones currently hidden from readers. */
  rawChunks(topicId: TopicId): RawChunk[] {
    return this.requireTopic(parseTopicId(topicId)).chunks.map((chunk) => ({
      ...chunk,
      payload: copyBytes(chunk.payload),
    }));
  }

  async getAccountKey(account: AccountId): Promise<AccountKey> {
    const accountId = parseAccountId(account);
    return this.keys.get(accountId) ?? { type: "UNSUPPORTED" };
  }

  async createTopic(_o: {
    memo: string;
    submitKey?: boolean;
    adminKey?: boolean;
  }): Promise<TopicId> {
    const topicId = `0.0.${this.nextTopic}`;
    this.nextTopic += 1;
    this.topics.set(topicId, { nextSequence: 1, chunks: [] });
    return topicId;
  }

  async submit(
    topicId: TopicId,
    payload: Bytes,
    options?: { maxChunks?: number },
  ): Promise<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }> {
    const topic = parseTopicId(topicId);
    const state = this.requireTopic(topic);
    const parts = splitChunks(payload, {
      chunkSize: this.chunkSize,
      maxChunks: options?.maxChunks ?? this.maxChunks,
    });
    return this.commitParts(topic, state, parts);
  }

  /**
   * Submit several payloads with round-robin chunk interleaving so a
   * `[firstSeq, lastSeq]` span contains other messages' chunks.
   */
  async submitInterleaved(
    topicId: TopicId,
    payloads: readonly Bytes[],
    options?: { maxChunks?: number },
  ): Promise<Array<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }>> {
    const topic = parseTopicId(topicId);
    const state = this.requireTopic(topic);
    const framed = payloads.map((payload) =>
      splitChunks(payload, {
        chunkSize: this.chunkSize,
        maxChunks: options?.maxChunks ?? this.maxChunks,
      }),
    );
    const txIds = framed.map(() => this.nextTxId());
    const indexes = framed.map(() => 0);
    const assigned: Array<{ seqs: number[]; stamps: string[] }> = framed.map(() => ({
      seqs: [],
      stamps: [],
    }));

    let remaining = framed.reduce((sum, parts) => sum + parts.length, 0);
    while (remaining > 0) {
      for (let i = 0; i < framed.length; i++) {
        const parts = framed[i];
        const cursor = indexes[i];
        const slot = assigned[i];
        const txId = txIds[i];
        if (
          parts === undefined ||
          cursor === undefined ||
          slot === undefined ||
          txId === undefined
        ) {
          continue;
        }
        if (cursor >= parts.length) continue;
        const payload = parts[cursor];
        if (payload === undefined) continue;
        const chunk = this.appendChunk(state, topic, payload, txId, cursor + 1, parts.length);
        slot.seqs.push(chunk.sequenceNumber);
        slot.stamps.push(chunk.consensusTimestamp);
        indexes[i] = cursor + 1;
        remaining -= 1;
      }
    }

    return assigned.map((slot) => {
      const firstSeq = slot.seqs[0];
      const lastSeq = slot.seqs[slot.seqs.length - 1];
      const consensusTimestamp = slot.stamps[slot.stamps.length - 1];
      if (firstSeq === undefined || lastSeq === undefined || consensusTimestamp === undefined) {
        throw new LedgerError("malformed", "interleaved submit produced an empty message");
      }
      return { firstSeq, lastSeq, consensusTimestamp };
    });
  }

  async getChunks(topicId: TopicId, options: ChunkQuery = {}): Promise<RawChunk[]> {
    const topic = parseTopicId(topicId);
    const state = this.requireTopic(topic);
    const afterSequence = options.afterSequence ?? 0;
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new LedgerError("invalid_sequence", "afterSequence must be a safe integer >= 0");
    }
    let rows = state.chunks.filter((chunk) => chunk.sequenceNumber > afterSequence);
    if (options.untilSequence !== undefined) {
      const until = parseSequenceNumber(options.untilSequence);
      rows = rows.filter((chunk) => chunk.sequenceNumber <= until);
    }
    if (options.afterTimestamp !== undefined) {
      const afterTimestamp = options.afterTimestamp;
      rows = rows.filter(
        (chunk) => compareConsensusTimestamp(chunk.consensusTimestamp, afterTimestamp) > 0,
      );
    }
    rows = rows.filter((chunk) => !this.isHidden(topic, chunk.sequenceNumber));
    if (this.duplicate) {
      rows = rows.flatMap((chunk) => [chunk, { ...chunk, payload: copyBytes(chunk.payload) }]);
    }
    if (this.reorder) {
      rows = [...rows].reverse();
    }
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
        throw new LedgerError("malformed", "limit must be a positive safe integer");
      }
      rows = rows.slice(0, options.limit);
    }
    return rows.map((chunk) => ({ ...chunk, payload: copyBytes(chunk.payload) }));
  }

  async getMessages(
    topicId: TopicId,
    options: { afterTimestamp?: string; afterSequence?: number; limit?: number } = {},
  ): Promise<LedgerMessage[]> {
    const chunks = await this.getChunks(topicId, {
      afterTimestamp: options.afterTimestamp,
      afterSequence: options.afterSequence,
    });
    let messages = reassembleChunks(chunks);
    if (options.afterSequence !== undefined && options.afterSequence > 0) {
      messages = messages.filter((message) => message.lastSeq > options.afterSequence!);
    }
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
        throw new LedgerError("malformed", "limit must be a positive safe integer");
      }
      messages = messages.slice(0, options.limit);
    }
    return messages;
  }

  watch(
    topicId: TopicId,
    from: { afterSequence: number },
    cb: (m: LedgerMessage) => void,
  ): () => void {
    parseTopicId(topicId);
    return watchTopic(this, topicId, from, cb, {
      now: this.now,
      ...this.watchOptions,
    });
  }

  private commitParts(
    topicId: TopicId,
    state: TopicState,
    parts: Bytes[],
  ): { firstSeq: number; lastSeq: number; consensusTimestamp: string } {
    const txId = this.nextTxId();
    const seqs: number[] = [];
    let lastStamp = "";
    for (let i = 0; i < parts.length; i++) {
      const payload = parts[i];
      if (payload === undefined) continue;
      const chunk = this.appendChunk(state, topicId, payload, txId, i + 1, parts.length);
      seqs.push(chunk.sequenceNumber);
      lastStamp = chunk.consensusTimestamp;
    }
    const firstSeq = seqs[0];
    const lastSeq = seqs[seqs.length - 1];
    if (firstSeq === undefined || lastSeq === undefined) {
      throw new LedgerError("malformed", "submit produced no chunks");
    }
    return { firstSeq, lastSeq, consensusTimestamp: lastStamp };
  }

  private appendChunk(
    state: TopicState,
    topicId: TopicId,
    payload: Bytes,
    initialTransactionId: string,
    chunkNumber: number,
    chunkTotal: number,
  ): RawChunk {
    const sequenceNumber = state.nextSequence;
    state.nextSequence += 1;
    const chunk: RawChunk = {
      topicId,
      sequenceNumber,
      consensusTimestamp: this.nextTimestamp(),
      payload: copyBytes(payload),
      payerAccountId: this.payerAccountId,
      initialTransactionId,
      chunkNumber,
      chunkTotal,
    };
    state.chunks.push(chunk);
    if (this.shouldDrop(sequenceNumber)) this.dropSequence(topicId, sequenceNumber);
    return chunk;
  }

  private shouldDrop(sequenceNumber: number): boolean {
    if (this.dropRate <= 0) return false;
    // Deterministic: drop when the sequence hashes into the drop window.
    const bucket = (sequenceNumber * 17 + 11) % 100;
    return bucket < Math.round(this.dropRate * 100);
  }

  private isHidden(topicId: string, sequenceNumber: number): boolean {
    return this.hidden.get(topicId)?.has(sequenceNumber) ?? false;
  }

  private requireTopic(topicId: TopicId): TopicState {
    const state = this.topics.get(topicId);
    if (state === undefined) {
      throw new LedgerError("mirror", `unknown topic ${topicId}`);
    }
    return state;
  }

  private nextTxId(): string {
    const id = `0.0.2@${this.clockSeconds}.${String(this.txCounter).padStart(9, "0")}`;
    this.txCounter += 1;
    return id;
  }

  private nextTimestamp(): string {
    const stamp = `${this.clockSeconds}.${String(this.clockNanos).padStart(9, "0")}`;
    this.clockNanos += 1;
    if (this.clockNanos > 999_999_999) {
      this.clockSeconds += 1;
      this.clockNanos = 1;
    }
    return stamp;
  }
}
