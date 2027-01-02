import type { AccountId, LedgerMessage, TopicId } from "@gram/protocol";
import { decodeBase64 } from "./bytes.js";
import { LedgerError } from "./errors.js";
import { parseAccountId, parseTopicId } from "./ids.js";
import { HEDERA_MAX_CHUNKS, reassembleChunks } from "./reassembler.js";
import { assertSafeSequenceLiterals, parseSequenceNumber } from "./sequence.js";
import type { AccountKey, ChunkQuery, ChunkReader, MirrorReader, RawChunk } from "./types.js";
import {
  parseHederaTransactionId,
  parseMirrorTransactionBody,
  type MirrorTransactionRecord,
} from "./transaction.js";
import { watchTopic, type WatchOptions } from "./watch.js";

/** Mainnet mirror REST root. CH-4. */
export const MAINNET_MIRROR_BASE = "https://mainnet.mirrornode.hedera.com/api/v1";

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 100;
const MAX_RETRIES = 6;
const INITIAL_BACKOFF_MS = 200;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export interface MirrorReaderOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  watch?: WatchOptions;
}

interface MirrorAccountResponse {
  account?: string;
  key?: { _type?: string; key?: string } | null;
}

interface MirrorChunkInfo {
  initial_transaction_id?: string | { account_id?: string; transaction_valid_start?: string };
  number?: number;
  total?: number;
}

interface MirrorChunkRow {
  consensus_timestamp?: string;
  message?: string;
  sequence_number?: unknown;
  payer_account_id?: string;
  topic_id?: string;
  chunk_info?: MirrorChunkInfo | null;
}

interface MirrorMessagesResponse {
  messages?: MirrorChunkRow[];
  links?: { next?: string | null };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new LedgerError("malformed", "limit must be a positive safe integer");
  }
  return Math.min(limit, MAX_PAGE_LIMIT);
}

function retryAfterMs(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after");
  if (header === null || header.length === 0) return fallback;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return fallback;
}

function initialTransactionId(info: MirrorChunkInfo | null | undefined, sequence: number): string {
  const initial = info?.initial_transaction_id;
  if (typeof initial === "string" && initial.length > 0) return initial;
  if (initial && typeof initial === "object") {
    const accountId = initial.account_id;
    const validStart = initial.transaction_valid_start;
    if (
      typeof accountId === "string" &&
      accountId.length > 0 &&
      typeof validStart === "string" &&
      validStart.length > 0
    ) {
      return `${accountId}@${validStart}`;
    }
  }
  return `seq:${sequence}`;
}

function ignoredChunk(topicId: TopicId, sequenceNumber: number, timestamp: string): RawChunk {
  return {
    topicId,
    sequenceNumber,
    consensusTimestamp: timestamp,
    payload: new Uint8Array(),
    initialTransactionId: `ignored:${sequenceNumber}`,
    chunkNumber: 1,
    chunkTotal: 1,
    ignored: true,
  };
}

export function parseMirrorChunk(topicId: TopicId, row: MirrorChunkRow): RawChunk {
  const sequenceNumber = parseSequenceNumber(row.sequence_number);
  if (typeof row.consensus_timestamp !== "string" || row.consensus_timestamp.length === 0) {
    throw new LedgerError("malformed", "mirror chunk is missing consensus_timestamp");
  }
  if (typeof row.message !== "string") {
    throw new LedgerError("malformed", "mirror chunk is missing message");
  }
  const payload = decodeBase64(row.message);
  if (payload === null) {
    throw new LedgerError("malformed", "mirror chunk message is not valid base64");
  }
  const total = row.chunk_info?.total ?? 1;
  const number = row.chunk_info?.number ?? 1;
  if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(number) || number < 1) {
    throw new LedgerError("malformed", "chunk_info.number and total must be positive integers");
  }
  if (number > total) {
    throw new LedgerError("malformed", "chunk_info.number exceeds chunk_info.total");
  }
  if (total > HEDERA_MAX_CHUNKS) {
    throw new LedgerError("malformed", `chunk_info.total exceeds ${HEDERA_MAX_CHUNKS}`);
  }
  const chunk: RawChunk = {
    topicId,
    sequenceNumber,
    consensusTimestamp: row.consensus_timestamp,
    payload,
    initialTransactionId: initialTransactionId(row.chunk_info, sequenceNumber),
    chunkNumber: number,
    chunkTotal: total,
  };
  if (typeof row.payer_account_id === "string" && row.payer_account_id.length > 0) {
    chunk.payerAccountId = parseAccountId(row.payer_account_id);
  }
  return chunk;
}

function mapAccountKey(body: MirrorAccountResponse): AccountKey {
  const type = body.key?._type;
  const keyHex = body.key?.key;
  if (
    (type === "ED25519" || type === "ECDSA_SECP256K1") &&
    typeof keyHex === "string" &&
    keyHex.length > 0
  ) {
    return { type, keyHex };
  }
  return { type: "UNSUPPORTED" };
}

/**
 * Hedera mainnet Mirror Node REST reader. Browser and Node `fetch`.
 * Rejects `0x` IDs before any request. Sequence numbers must be safe integers.
 */
export class RestMirrorReader implements MirrorReader, ChunkReader {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly signal: AbortSignal | undefined;
  private readonly watchOptions: WatchOptions;

  constructor(options: MirrorReaderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? MAINNET_MIRROR_BASE).replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.signal = options.signal;
    this.watchOptions = { signal: options.signal, ...options.watch };
  }

  /**
   * Look up a crypto transaction by id. 404 means the mirror has not ingested it yet.
   * Rejects `0x` identifiers before any request.
   */
  async getTransaction(transactionId: string): Promise<MirrorTransactionRecord | null> {
    const parsed = parseHederaTransactionId(transactionId);
    try {
      const body = await this.getJson<unknown>(`${this.baseUrl}/transactions/${parsed.mirrorId}`);
      return parseMirrorTransactionBody(body, parsed.sdkId);
    } catch (error) {
      if (error instanceof LedgerError && error.status === 404) return null;
      throw error;
    }
  }

  async getAccountKey(account: AccountId): Promise<AccountKey> {
    const accountId = parseAccountId(account);
    try {
      const body = await this.getJson<MirrorAccountResponse>(
        `${this.baseUrl}/accounts/${accountId}`,
      );
      return mapAccountKey(body);
    } catch (error) {
      if (error instanceof LedgerError && error.status === 404) {
        return { type: "UNSUPPORTED" };
      }
      throw error;
    }
  }

  async getChunks(topic: TopicId, options: ChunkQuery = {}): Promise<RawChunk[]> {
    const topicId = parseTopicId(topic);
    const resultCap = options.limit;
    if (resultCap !== undefined && (!Number.isSafeInteger(resultCap) || resultCap < 1)) {
      throw new LedgerError("malformed", "limit must be a positive safe integer");
    }
    const pageSize = pageLimit(resultCap);
    const params = new URLSearchParams();
    params.set("order", "asc");
    params.set("limit", String(pageSize));
    if (options.afterSequence !== undefined) {
      if (!Number.isSafeInteger(options.afterSequence) || options.afterSequence < 0) {
        throw new LedgerError("invalid_sequence", "afterSequence must be a safe integer >= 0");
      }
      if (options.afterSequence > 0) params.set("sequencenumber", `gt:${options.afterSequence}`);
    }
    if (options.untilSequence !== undefined) {
      parseSequenceNumber(options.untilSequence);
      params.set("sequencenumber", `lte:${options.untilSequence}`);
      if (options.afterSequence !== undefined && options.afterSequence > 0) {
        params.delete("sequencenumber");
        params.append("sequencenumber", `gt:${options.afterSequence}`);
        params.append("sequencenumber", `lte:${options.untilSequence}`);
      }
    }
    if (options.afterTimestamp !== undefined) {
      params.set("timestamp", `gt:${options.afterTimestamp}`);
    }

    let url: string | null = `${this.baseUrl}/topics/${topicId}/messages?${params.toString()}`;
    const chunks: RawChunk[] = [];
    const seen = new Set<string>();
    while (url !== null) {
      if (seen.has(url)) {
        throw new LedgerError("mirror", "mirror pagination loop detected");
      }
      seen.add(url);
      const text = await this.getText(url);
      assertSafeSequenceLiterals(text);
      const body = JSON.parse(text) as MirrorMessagesResponse;
      for (const row of body.messages ?? []) {
        const sequenceNumber = parseSequenceNumber(row.sequence_number);
        if (options.untilSequence !== undefined && sequenceNumber > options.untilSequence) continue;
        try {
          chunks.push(parseMirrorChunk(topicId, row));
        } catch (error) {
          if (error instanceof LedgerError && error.code === "invalid_sequence") throw error;
          const stamp =
            typeof row.consensus_timestamp === "string" ? row.consensus_timestamp : "0.0";
          chunks.push(ignoredChunk(topicId, sequenceNumber, stamp));
        }
        if (resultCap !== undefined && chunks.length >= resultCap) {
          chunks.sort((left, right) => left.sequenceNumber - right.sequenceNumber);
          return chunks.slice(0, resultCap);
        }
      }
      url = this.resolveNext(body.links?.next);
    }
    chunks.sort((left, right) => left.sequenceNumber - right.sequenceNumber);
    return resultCap === undefined ? chunks : chunks.slice(0, resultCap);
  }

  async getMessages(
    topic: TopicId,
    options: { afterTimestamp?: string; afterSequence?: number; limit?: number } = {},
  ): Promise<LedgerMessage[]> {
    const topicId = parseTopicId(topic);
    const resultCap = options.limit;
    if (resultCap !== undefined && (!Number.isSafeInteger(resultCap) || resultCap < 1)) {
      throw new LedgerError("malformed", "limit must be a positive safe integer");
    }

    const collected: RawChunk[] = [];
    let afterSequence = options.afterSequence ?? 0;
    let exhausted = false;
    while (!exhausted) {
      const page = await this.getChunks(topicId, {
        afterTimestamp: options.afterTimestamp,
        afterSequence,
        limit: DEFAULT_PAGE_LIMIT,
      });
      if (page.length === 0) break;
      collected.push(...page);
      const last = page[page.length - 1];
      if (last === undefined || page.length < DEFAULT_PAGE_LIMIT) exhausted = true;
      else afterSequence = last.sequenceNumber;

      const messages = this.finishMessages(collected, options.afterSequence);
      if (resultCap !== undefined && messages.length >= resultCap) {
        return messages.slice(0, resultCap);
      }
      if (exhausted) return resultCap === undefined ? messages : messages.slice(0, resultCap);
    }
    const messages = this.finishMessages(collected, options.afterSequence);
    return resultCap === undefined ? messages : messages.slice(0, resultCap);
  }

  watch(
    topic: TopicId,
    from: { afterSequence: number },
    cb: (m: LedgerMessage) => void,
  ): () => void {
    return watchTopic(this, topic, from, cb, this.watchOptions);
  }

  resolveNext(next: string | null | undefined): string | null {
    if (next === undefined || next === null || next.length === 0) return null;
    const base = new URL(this.baseUrl);
    const resolved = new URL(next, this.baseUrl);
    if (resolved.origin !== base.origin || resolved.protocol !== base.protocol) {
      throw new LedgerError("mirror", "mirror pagination link left the configured origin");
    }
    return resolved.toString();
  }

  private finishMessages(chunks: RawChunk[], afterSequence: number | undefined): LedgerMessage[] {
    const messages = reassembleChunks(chunks.filter((chunk) => chunk.ignored !== true));
    if (afterSequence !== undefined && afterSequence > 0) {
      return messages.filter((message) => message.lastSeq > afterSequence);
    }
    return messages;
  }

  private async getJson<T>(url: string): Promise<T> {
    const text = await this.getText(url);
    return JSON.parse(text) as T;
  }

  private async getText(url: string): Promise<string> {
    let delay = INITIAL_BACKOFF_MS;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      if (this.signal?.aborted) {
        throw new LedgerError("mirror", "Mirror node request was aborted");
      }
      const response = await this.fetchImpl(url, this.signal ? { signal: this.signal } : undefined);
      if (RETRYABLE_STATUS.has(response.status)) {
        if (attempt === MAX_RETRIES - 1) {
          throw new LedgerError(
            response.status === 429 ? "rate_limited" : "mirror",
            `Mirror node request failed (${response.status})`,
            response.status,
          );
        }
        const jitter = Math.floor(this.random() * delay);
        await this.sleep(retryAfterMs(response, delay) + jitter);
        delay *= 2;
        continue;
      }
      if (response.status === 404) {
        throw new LedgerError("mirror", `Mirror node returned 404 for ${url}`, 404);
      }
      if (!response.ok) {
        throw new LedgerError(
          "mirror",
          `Mirror node request failed (${response.status})`,
          response.status,
        );
      }
      return response.text();
    }
    throw new LedgerError("rate_limited", "Mirror node rate-limited this request");
  }
}

export function createMirrorReader(options: MirrorReaderOptions = {}): RestMirrorReader {
  return new RestMirrorReader(options);
}
