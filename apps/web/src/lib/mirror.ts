import type { AccountId, LedgerMessage, TopicId } from "@gram/protocol";
import {
  normalizeMirrorTransactionId as normalizeLedgerTransactionId,
  parseMirrorTransactionBody,
} from "@gram/ledger";
import { parseAccountId } from "./account.js";
import { MIRROR_BASE } from "./config.js";
import { formatTinybars } from "./hbar.js";

export interface MirrorAccount {
  accountId: AccountId;
  tinybars: bigint;
  hbar: string;
  keyType: "ED25519" | "ECDSA_SECP256K1" | "UNSUPPORTED";
  keyHex: string | null;
}

export interface MirrorTransfer {
  account: string;
  tinybars: bigint;
}

export interface MirrorClient {
  getAccount(accountId: string): Promise<MirrorAccount | null>;
  getMessages(
    topicId: TopicId,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<LedgerMessage[]>;
  getTransaction(transactionId: string): Promise<MirrorTransaction | null>;
  listRecentCryptoTransfers?(
    accountId: string,
    peer: string,
    sinceMs: number,
  ): Promise<MirrorTransaction[]>;
}

export interface MirrorTransaction {
  transactionId: string;
  entityId: string | null;
  consensusTimestamp: string | null;
  result: string | null;
  transfers: MirrorTransfer[];
}

interface MirrorAccountResponse {
  account?: string;
  balance?: { balance?: number | string };
  key?: { _type?: string; key?: string };
}

interface MirrorChunkRow {
  consensus_timestamp?: string;
  message?: string;
  sequence_number?: number;
  payer_account_id?: string;
  chunk_info?: {
    initial_transaction_id?: string | { transaction_valid_start?: string; account_id?: string };
    number?: number;
    total?: number;
  } | null;
}

interface MirrorMessagesResponse {
  messages?: MirrorChunkRow[];
  links?: { next?: string | null };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function safeSequence(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function chunkGroupId(row: MirrorChunkRow): string {
  const initial = row.chunk_info?.initial_transaction_id;
  if (typeof initial === "string" && initial.length > 0) return initial;
  if (initial && typeof initial === "object") {
    return `${initial.account_id ?? ""}@${initial.transaction_valid_start ?? ""}`;
  }
  return `seq:${row.sequence_number ?? 0}`;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Reassemble HCS chunks by `chunk_info.initial_transaction_id`. Incomplete sets are dropped. */
export function reassembleTopicMessages(topicId: string, rows: MirrorChunkRow[]): LedgerMessage[] {
  const groups = new Map<string, MirrorChunkRow[]>();
  for (const row of rows) {
    const seq = safeSequence(row.sequence_number);
    if (seq === null || typeof row.consensus_timestamp !== "string" || typeof row.message !== "string") {
      continue;
    }
    const id = chunkGroupId(row);
    const list = groups.get(id) ?? [];
    list.push(row);
    groups.set(id, list);
  }
  const messages: LedgerMessage[] = [];
  for (const group of groups.values()) {
    const total = group[0]?.chunk_info?.total ?? 1;
    if (!Number.isSafeInteger(total) || total < 1 || group.length !== total) continue;
    const ordered = group.toSorted(
      (left, right) => (left.chunk_info?.number ?? 1) - (right.chunk_info?.number ?? 1),
    );
    const numbers = ordered.map((row) => row.chunk_info?.number ?? 1);
    if (numbers.some((number, index) => number !== index + 1)) continue;
    const firstSeq = safeSequence(ordered[0]?.sequence_number);
    const last = ordered[ordered.length - 1];
    const lastSeq = safeSequence(last?.sequence_number);
    if (firstSeq === null || lastSeq === null || typeof last?.consensus_timestamp !== "string") continue;
    const payer = last.payer_account_id ? parseAccountId(last.payer_account_id) : null;
    messages.push({
      topicId,
      firstSeq,
      lastSeq,
      consensusTimestamp: last.consensus_timestamp,
      payload: concatBytes(ordered.map((row) => decodeBase64(row.message ?? ""))),
      ...(payer?.ok ? { payerAccountId: payer.accountId } : {}),
    });
  }
  return messages.sort((left, right) => left.lastSeq - right.lastSeq);
}

export function tinybarsToHbar(tinybars: bigint): string {
  return formatTinybars(tinybars);
}

export function normalizeMirrorTransactionId(transactionId: string): string {
  return normalizeLedgerTransactionId(transactionId);
}

/** Stable redemption key: mirror transaction id plus the receipt consensus time. */
export function paymentRedemptionKey(transactionId: string, consensusTimestamp: string): string {
  return `${normalizeMirrorTransactionId(transactionId)}|${consensusTimestamp}`;
}

const MIRROR_RETRY_AFTER_CAP_MS = 10_000;
const MIRROR_RETRY_TOTAL_MS = 20_000;

function retryAfterDelayMs(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after");
  let delay = fallback;
  if (header !== null && header.length > 0) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) delay = Math.max(fallback, Math.ceil(seconds * 1000));
    else {
      const dateMs = Date.parse(header);
      if (Number.isFinite(dateMs)) delay = Math.max(fallback, dateMs - Date.now());
    }
  }
  return Math.min(MIRROR_RETRY_AFTER_CAP_MS, Math.max(0, delay));
}

const MIRROR_FETCH_TIMEOUT_MS = 8_000;

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
): Promise<{ response: Response; readJson: () => Promise<unknown>; finish: () => void }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MIRROR_FETCH_TIMEOUT_MS);
  const finish = () => clearTimeout(timer);
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    return {
      response,
      finish,
      readJson: async () => {
        try {
          return await response.json();
        } finally {
          finish();
        }
      },
    };
  } catch (cause) {
    finish();
    throw cause;
  }
}

async function fetchWithBackoff(
  fetchImpl: typeof fetch,
  url: string,
): Promise<{ response: Response; readJson: () => Promise<unknown>; finish: () => void }> {
  let delay = 400;
  let waited = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await fetchWithTimeout(fetchImpl, url);
    if (result.response.status !== 429) return result;
    const pause = retryAfterDelayMs(result.response, delay);
    if (waited + pause > MIRROR_RETRY_TOTAL_MS) {
      throw new Error("Mirror node rate-limited this request. Try again in a few seconds.");
    }
    waited += pause;
    await new Promise((resolve) => setTimeout(resolve, pause));
    delay *= 2;
  }
  throw new Error("Mirror node rate-limited this request. Try again in a few seconds.");
}

function nextUrl(next: string | null | undefined): string | null {
  if (!next) return null;
  if (next.startsWith("http://") || next.startsWith("https://")) return next;
  return `https://mainnet-public.mirrornode.hedera.com${next.startsWith("/") ? next : `/${next}`}`;
}

export function createMirrorClient(fetchImpl: typeof fetch = fetch): MirrorClient {
  return {
    async getAccount(accountId) {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      const lookup = await fetchWithBackoff(fetchImpl, `${MIRROR_BASE}/accounts/${parsed.accountId}`);
      if (lookup.response.status === 404) {
        lookup.finish();
        return null;
      }
      if (!lookup.response.ok) {
        lookup.finish();
        throw new Error(`Mirror account lookup failed (${lookup.response.status})`);
      }
      const body = (await lookup.readJson()) as MirrorAccountResponse;
      const id = parseAccountId(body.account ?? parsed.accountId);
      if (!id.ok) return null;
      const tinybars = BigInt(body.balance?.balance ?? 0);
      const keyType =
        body.key?._type === "ED25519" || body.key?._type === "ECDSA_SECP256K1"
          ? body.key._type
          : "UNSUPPORTED";
      return {
        accountId: id.accountId,
        tinybars,
        hbar: formatTinybars(tinybars),
        keyType,
        keyHex: body.key?.key ?? null,
      };
    },

    async getMessages(topicId, options = {}) {
      const parsed = parseAccountId(topicId);
      if (!parsed.ok) throw new Error(parsed.message);
      const limit = options.limit ?? 100;
      const after = options.afterSequence ?? 0;
      let url: string | null =
        `${MIRROR_BASE}/topics/${parsed.accountId}/messages?order=asc&limit=${limit}${
          after > 0 ? `&sequencenumber=gt:${after}` : ""
        }`;
      const rows: MirrorChunkRow[] = [];
      while (url) {
        const lookup = await fetchWithBackoff(fetchImpl, url);
        if (lookup.response.status === 404) {
          lookup.finish();
          return [];
        }
        if (!lookup.response.ok) {
          lookup.finish();
          throw new Error(`Mirror topic read failed (${lookup.response.status})`);
        }
        const body = (await lookup.readJson()) as MirrorMessagesResponse;
        rows.push(...(body.messages ?? []));
        url = nextUrl(body.links?.next);
      }
      return reassembleTopicMessages(parsed.accountId, rows);
    },

    async getTransaction(transactionId) {
      const normalized = normalizeMirrorTransactionId(transactionId);
      const lookup = await fetchWithBackoff(fetchImpl, `${MIRROR_BASE}/transactions/${normalized}`);
      if (lookup.response.status === 404) {
        lookup.finish();
        return null;
      }
      if (!lookup.response.ok) {
        lookup.finish();
        throw new Error(`Mirror transaction lookup failed (${lookup.response.status})`);
      }
      const parsed = parseMirrorTransactionBody(await lookup.readJson(), transactionId);
      if (!parsed) throw new Error("Mirror transaction response was malformed or had no parent row.");
      return {
        transactionId: parsed.transactionId || transactionId,
        entityId: parsed.entityId,
        consensusTimestamp: parsed.consensusTimestamp,
        result: parsed.result,
        transfers: parsed.transfers,
      };
    },

    async listRecentCryptoTransfers(accountId, peer, sinceMs) {
      const from = parseAccountId(accountId);
      const to = parseAccountId(peer);
      if (!from.ok) throw new Error(from.message);
      if (!to.ok) throw new Error(to.message);
      const sinceSeconds = Math.max(0, Math.floor(sinceMs / 1000));
      let url: string | null =
        `${MIRROR_BASE}/transactions?account.id=${from.accountId}&account.id=${to.accountId}` +
        `&order=desc&limit=100&timestamp=gte:${sinceSeconds}`;
      const matches: MirrorTransaction[] = [];
      let pages = 0;
      while (url) {
        pages += 1;
        if (pages > 20) throw new Error("Mirror transfer lookup exceeded the page limit.");
        const lookup = await fetchWithBackoff(fetchImpl, url);
        if (lookup.response.status === 404) {
          lookup.finish();
          throw new Error("Mirror transfer lookup failed (404)");
        }
        if (!lookup.response.ok) {
          lookup.finish();
          throw new Error(`Mirror transfer lookup failed (${lookup.response.status})`);
        }
        const body = (await lookup.readJson()) as {
          transactions?: Array<{
            transaction_id?: string;
            result?: string;
            consensus_timestamp?: string;
            transfers?: Array<{ account?: string; amount?: number | string }>;
          }>;
          links?: { next?: string | null };
        };
        if (!body || !Array.isArray(body.transactions)) {
          throw new Error("Mirror transfer lookup returned a malformed response.");
        }
        for (const row of body.transactions) {
          if (row?.result !== "SUCCESS") continue;
          const transfers = [];
          for (const transfer of row.transfers ?? []) {
            if (!transfer.account || transfer.amount === undefined) continue;
            try {
              const tinybars = typeof transfer.amount === "bigint" ? transfer.amount : BigInt(String(transfer.amount));
              transfers.push({ account: transfer.account, tinybars });
            } catch {
              continue;
            }
          }
          const sender = transfers.find((transfer) => transfer.account === from.accountId);
          const receiver = transfers.find((transfer) => transfer.account === to.accountId);
          if (!sender || sender.tinybars >= 0n || !receiver || receiver.tinybars <= 0n) continue;
          matches.push({
            transactionId: row.transaction_id ?? "",
            entityId: null,
            consensusTimestamp: row.consensus_timestamp ?? null,
            result: row.result ?? null,
            transfers,
          });
        }
        url = nextUrl(body.links?.next);
      }
      return matches;
    },
  };
}
