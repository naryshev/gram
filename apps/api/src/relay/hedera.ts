import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
} from "@hiero-ledger/sdk";
import { decodeBase64 } from "@gram/ledger";
import type { AccountKey, RawChunk } from "@gram/ledger";
import { MAX_CHUNKS, type Bytes } from "@gram/protocol";
import type { HcsRelay, SubmitResult } from "./types.js";

interface MirrorAccountResponse {
  key?: { _type?: string; key?: string } | null;
}

interface MirrorChunkRow {
  sequence_number?: number;
  consensus_timestamp?: string;
  message?: string;
  payer_account_id?: string;
  chunk_info?: {
    initial_transaction_id?: string | { account_id?: string; transaction_valid_start?: string };
    number?: number;
    total?: number;
  };
}

function parseOperatorKey(raw: string): PrivateKey {
  try {
    return PrivateKey.fromString(raw);
  } catch {
    return PrivateKey.fromStringED25519(raw);
  }
}

function txIdString(
  value: string | { account_id?: string; transaction_valid_start?: string } | undefined,
): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  return `${value.account_id ?? ""}@${value.transaction_valid_start ?? ""}`;
}

export class HederaHcsRelay implements HcsRelay {
  private readonly client: Client;
  private readonly mirrorUrl: string;

  constructor(operatorId: string, operatorKey: string, mirrorUrl: string) {
    this.client = Client.forMainnet();
    this.client.setOperator(AccountId.fromString(operatorId), parseOperatorKey(operatorKey));
    this.mirrorUrl = mirrorUrl.replace(/\/$/, "");
  }

  async createTopic(options: {
    memo: string;
    submitKey?: boolean;
    adminKey?: boolean;
  }): Promise<string> {
    const tx = new TopicCreateTransaction().setTopicMemo(options.memo);
    const operatorKey = this.client.operatorPublicKey;
    if (options.adminKey !== false && operatorKey) tx.setAdminKey(operatorKey);
    if (options.submitKey && operatorKey) tx.setSubmitKey(operatorKey);
    const response = await tx.execute(this.client);
    const receipt = await response.getReceipt(this.client);
    if (!receipt.topicId) throw new Error("topic create did not return a topic id");
    return receipt.topicId.toString();
  }

  async submit(
    topicId: string,
    payload: Bytes,
    options?: { maxChunks?: number },
  ): Promise<SubmitResult> {
    const tx = new TopicMessageSubmitTransaction()
      .setTopicId(TopicId.fromString(topicId))
      .setMessage(payload)
      .setMaxChunks(options?.maxChunks ?? MAX_CHUNKS);
    const response = await tx.execute(this.client);
    const receipt = await response.getReceipt(this.client);
    const lastSeq = Number(receipt.topicSequenceNumber?.toString() ?? "0");
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 1) {
      throw new Error("submit receipt missing topic sequence");
    }
    const chunks = await this.waitForChunks(topicId, lastSeq);
    const last = chunks.find((chunk) => chunk.sequenceNumber === lastSeq) ?? chunks[chunks.length - 1];
    const firstSeq = lastSeq - Math.max(0, (last?.chunkTotal ?? 1) - 1);
    return {
      firstSeq,
      lastSeq,
      consensusTimestamp: last?.consensusTimestamp ?? `${Math.floor(Date.now() / 1000)}.000000000`,
    };
  }

  async getChunks(
    topicId: string,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<RawChunk[]> {
    const params = new URLSearchParams();
    params.set("order", "asc");
    params.set("limit", String(options?.limit ?? 100));
    if (options?.afterSequence !== undefined) {
      params.set("sequencenumber", `gt:${options.afterSequence}`);
    }
    const url = `${this.mirrorUrl}/topics/${encodeURIComponent(topicId)}/messages?${params.toString()}`;
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`mirror topic messages failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as { messages?: MirrorChunkRow[] };
    const rows = body.messages ?? [];
    const chunks: RawChunk[] = [];
    for (const row of rows) {
      const sequenceNumber = row.sequence_number;
      const consensusTimestamp = row.consensus_timestamp;
      const message = row.message;
      if (
        sequenceNumber === undefined ||
        consensusTimestamp === undefined ||
        message === undefined
      ) {
        continue;
      }
      const payload = decodeBase64(message);
      if (!payload) continue;
      chunks.push({
        topicId,
        sequenceNumber,
        consensusTimestamp,
        payload,
        payerAccountId: row.payer_account_id,
        initialTransactionId: txIdString(row.chunk_info?.initial_transaction_id),
        chunkNumber: row.chunk_info?.number ?? 1,
        chunkTotal: row.chunk_info?.total ?? 1,
      });
    }
    return chunks;
  }

  async getAccountKey(account: string): Promise<AccountKey> {
    const url = `${this.mirrorUrl}/accounts/${encodeURIComponent(account)}`;
    const response = await fetch(url);
    if (response.status === 404) return { type: "UNSUPPORTED" };
    if (!response.ok) {
      throw new Error(`mirror account lookup failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as MirrorAccountResponse;
    const type = body.key?._type;
    const keyHex = body.key?.key;
    if ((type === "ED25519" || type === "ECDSA_SECP256K1") && typeof keyHex === "string") {
      return { type, keyHex };
    }
    return { type: "UNSUPPORTED" };
  }

  async close(): Promise<void> {
    this.client.close();
  }

  private async waitForChunks(topicId: string, lastSeq: number): Promise<RawChunk[]> {
    for (let attempt = 0; attempt < 16; attempt++) {
      const chunks = await this.getChunks(topicId, {
        afterSequence: Math.max(0, lastSeq - 20),
        limit: 25,
      });
      if (chunks.some((chunk) => chunk.sequenceNumber === lastSeq)) return chunks;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return this.getChunks(topicId, { afterSequence: Math.max(0, lastSeq - 20), limit: 25 });
  }
}
