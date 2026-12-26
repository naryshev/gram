import type { AccountId, Bytes, LedgerMessage, TopicId } from "@gram/protocol";

/** Ledger-side §11.3 interfaces. Signatures match SPEC; extra methods extend. */

export interface WalletSession {
  accountId: AccountId;
  network: "mainnet" | "testnet" | "previewnet";
  walletName?: string;
  signMessage(ascii: string): Promise<{ signatureMapB64url: string }>;
  disconnect(): Promise<void>;
}

export interface WalletConnector {
  connect(): Promise<WalletSession>;
  restore(): Promise<WalletSession | null>;
}

export type AccountKey =
  { type: "ED25519" | "ECDSA_SECP256K1"; keyHex: string } | { type: "UNSUPPORTED" };

export interface MirrorReader {
  getAccountKey(a: AccountId): Promise<AccountKey>;
  getMessages(
    t: TopicId,
    o: { afterTimestamp?: string; afterSequence?: number; limit?: number },
  ): Promise<LedgerMessage[]>;
  watch(t: TopicId, from: { afterSequence: number }, cb: (m: LedgerMessage) => void): () => void;
}

export interface HederaSubmitter {
  createTopic(o: { memo: string; submitKey?: boolean; adminKey?: boolean }): Promise<TopicId>;
  submit(
    t: TopicId,
    payload: Bytes,
    o?: { maxChunks?: number },
  ): Promise<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }>;
}

/**
 * One raw HCS chunk as stored on the topic. Gap detection runs over
 * `sequenceNumber` before reassembly (§7.3).
 */
export interface RawChunk {
  topicId: TopicId;
  sequenceNumber: number;
  consensusTimestamp: string;
  payload: Bytes;
  payerAccountId?: AccountId;
  initialTransactionId: string;
  chunkNumber: number;
  chunkTotal: number;
  /** Present when the row occupied a sequence but failed chunk validation. */
  ignored?: boolean;
}

export interface ChunkQuery {
  afterTimestamp?: string;
  afterSequence?: number;
  untilSequence?: number;
  limit?: number;
}

export interface ChunkReader {
  getChunks(t: TopicId, o?: ChunkQuery): Promise<RawChunk[]>;
}
