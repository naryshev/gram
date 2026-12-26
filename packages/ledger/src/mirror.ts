import type { AccountId, LedgerMessage, TopicId } from "@gram/protocol";
import { decodeBase64 } from "./bytes.js";
import { LedgerError } from "./errors.js";
import { parseAccountId, parseTopicId } from "./ids.js";
import { reassembleChunks } from "./reassembler.js";
import { assertSafeSequenceLiterals, parseSequenceNumber } from "./sequence.js";
import type { AccountKey, ChunkReader, MirrorReader, RawChunk } from "./types.js";
import { watchTopic, type WatchOptions } from "./watch.js";

/** Mainnet mirror REST root. CH-4. */
export const MAINNET_MIRROR_BASE = "https://mainnet.mirrornode.hedera.com/api/v1";

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 100;
const MAX_RETRIES = 6;
const INITIAL_BACKOFF_MS = 200;

export interface MirrorReaderOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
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
  return fallback;
}

function initialTransactionId(info: MirrorChunkInfo | null | undefined, sequence: number): string {
  const initial = info?.initial_transaction_id;
  if (typeof initial === "string" && initial.length > 0) return initial;
  if (initial && typeof initial === "object") {
    return `${initial.account_id ?? ""}@${initial.transaction_valid_start ?? ""}`;
  }
  return `seq:${sequence}`;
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
  private readonly watchOptions: WatchOptions;

  constructor(options: MirrorReaderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? MAINNET_MIRROR_BASE).replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.watchOptions = options.watch ?? {};
  }

  async getAccountKey(account: AccountId): Promise<AccountKey> {
    const accountId = parseAccountId(account);
    const body = await this.getJson<MirrorAccountResponse>(`${this.baseUrl}/accounts/${accountId}`);
    return mapAccountKey(body);
  }

  async getChunks(
    topic: TopicId,
    options: { afterTimestamp?: string; afterSequence?: number; limit?: number } = {},
  ): Promise<RawChunk[]> {
    const topicId = parseTopicId(topic);
    const limit = pageLimit(options.limit);
    const params = new URLSearchParams();
    params.set("order", "asc");
    params.set("limit", String(limit));
    if (options.afterSequence !== undefined) {
      if (!Number.isSafeInteger(options.afterSequence) || options.afterSequence < 0) {
        throw new LedgerError("invalid_sequence", "afterSequence must be a safe integer >= 0");
      }
      if (options.afterSequence > 0) params.set("sequencenumber", `gt:${options.afterSequence}`);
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
        chunks.push(parseMirrorChunk(topicId, row));
      }
      url = this.resolveNext(body.links?.next);
    }
    chunks.sort((left, right) => left.sequenceNumber - right.sequenceNumber);
    return chunks;
  }

  async getMessages(
    topic: TopicId,
    options: { afterTimestamp?: string; afterSequence?: number; limit?: number } = {},
  ): Promise<LedgerMessage[]> {
    const chunks = await this.getChunks(topic, options);
    const messages = reassembleChunks(chunks);
    if (options.afterSequence !== undefined && options.afterSequence > 0) {
      return messages.filter((message) => message.lastSeq > options.afterSequence!);
    }
    return messages;
  }

  watch(
    topic: TopicId,
    from: { afterSequence: number },
    cb: (m: LedgerMessage) => void,
  ): () => void {
    return watchTopic(this, topic, from, cb, this.watchOptions);
  }

  private resolveNext(next: string | null | undefined): string | null {
    if (next === undefined || next === null || next.length === 0) return null;
    if (next.startsWith("http://") || next.startsWith("https://")) return next;
    const origin = new URL(this.baseUrl).origin;
    return `${origin}${next.startsWith("/") ? next : `/${next}`}`;
  }

  private async getJson<T>(url: string): Promise<T> {
    const text = await this.getText(url);
    return JSON.parse(text) as T;
  }

  private async getText(url: string): Promise<string> {
    let delay = INITIAL_BACKOFF_MS;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const response = await this.fetchImpl(url);
      if (response.status === 429) {
        if (attempt === MAX_RETRIES - 1) {
          throw new LedgerError("rate_limited", "Mirror node rate-limited this request");
        }
        await this.sleep(retryAfterMs(response, delay));
        delay *= 2;
        continue;
      }
      if (response.status === 404) {
        throw new LedgerError("mirror", `Mirror node returned 404 for ${url}`);
      }
      if (!response.ok) {
        throw new LedgerError("mirror", `Mirror node request failed (${response.status})`);
      }
      return response.text();
    }
    throw new LedgerError("rate_limited", "Mirror node rate-limited this request");
  }
}

export function createMirrorReader(options: MirrorReaderOptions = {}): RestMirrorReader {
  return new RestMirrorReader(options);
}
