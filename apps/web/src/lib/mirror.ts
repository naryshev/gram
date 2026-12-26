import type { AccountId, LedgerMessage, TopicId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import { MIRROR_BASE } from "./config.js";

export interface MirrorAccount {
  accountId: AccountId;
  tinybars: bigint;
  hbar: number;
  keyType: "ED25519" | "ECDSA_SECP256K1" | "UNSUPPORTED";
  keyHex: string | null;
}

export interface MirrorClient {
  getAccount(accountId: string): Promise<MirrorAccount | null>;
  getMessages(
    topicId: TopicId,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<LedgerMessage[]>;
  getTransaction(transactionId: string): Promise<MirrorTransaction | null>;
}

export interface MirrorTransaction {
  transactionId: string;
  entityId: string | null;
  consensusTimestamp: string | null;
}

interface MirrorAccountResponse {
  account?: string;
  balance?: { balance?: number };
  key?: { _type?: string; key?: string };
}

interface MirrorMessagesResponse {
  messages?: Array<{
    consensus_timestamp?: string;
    message?: string;
    sequence_number?: number;
    chunk_info?: {
      initial_transaction_id?: string;
      number?: number;
      total?: number;
    } | null;
  }>;
  links?: { next?: string | null };
}

interface MirrorTransactionsResponse {
  transactions?: Array<{
    consensus_timestamp?: string;
    entity_id?: string | null;
    transaction_id?: string;
  }>;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function tinybarsToHbar(tinybars: bigint): number {
  return Number(tinybars) / 100_000_000;
}

export function normalizeMirrorTransactionId(transactionId: string): string {
  return transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
}

export function createMirrorClient(fetchImpl: typeof fetch = fetch): MirrorClient {
  return {
    async getAccount(accountId) {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      const response = await fetchImpl(`${MIRROR_BASE}/accounts/${parsed.accountId}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Mirror account lookup failed (${response.status})`);
      const body = (await response.json()) as MirrorAccountResponse;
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
        hbar: tinybarsToHbar(tinybars),
        keyType,
        keyHex: body.key?.key ?? null,
      };
    },

    async getMessages(topicId, options = {}) {
      const parsed = parseAccountId(topicId);
      if (!parsed.ok) throw new Error(parsed.message);
      const limit = options.limit ?? 100;
      const after = options.afterSequence ?? 0;
      const url = `${MIRROR_BASE}/topics/${parsed.accountId}/messages?order=asc&limit=${limit}${
        after > 0 ? `&sequencenumber=gt:${after}` : ""
      }`;
      const response = await fetchImpl(url);
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`Mirror topic read failed (${response.status})`);
      const body = (await response.json()) as MirrorMessagesResponse;
      const rows = body.messages ?? [];
      const messages: LedgerMessage[] = [];
      for (const row of rows) {
        if (
          typeof row.sequence_number !== "number" ||
          !Number.isSafeInteger(row.sequence_number) ||
          row.sequence_number < 1 ||
          typeof row.consensus_timestamp !== "string" ||
          typeof row.message !== "string"
        ) {
          continue;
        }
        messages.push({
          topicId: parsed.accountId,
          firstSeq: row.sequence_number,
          lastSeq: row.sequence_number,
          consensusTimestamp: row.consensus_timestamp,
          payload: decodeBase64(row.message),
        });
      }
      return messages;
    },

    async getTransaction(transactionId) {
      const normalized = normalizeMirrorTransactionId(transactionId);
      const response = await fetchImpl(`${MIRROR_BASE}/transactions/${normalized}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Mirror transaction lookup failed (${response.status})`);
      const body = (await response.json()) as MirrorTransactionsResponse;
      const row = body.transactions?.[0];
      if (!row) return null;
      return {
        transactionId: row.transaction_id ?? transactionId,
        entityId: row.entity_id ?? null,
        consensusTimestamp: row.consensus_timestamp ?? null,
      };
    },
  };
}
