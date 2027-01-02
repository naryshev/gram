import type { Bytes, TopicId } from "@gram/protocol";
import type { AccountKey, RawChunk } from "@gram/ledger";
import type { DbExecutor } from "../db/client.js";

export interface SubmitResult {
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
}

export interface HcsRelay {
  /** True when submit() writes directly to Postgres hcs_cache, so redundant persist/backfill reads are skipped. */
  readonly persistsToCache?: boolean;
  /** Return a relay view that uses the caller's transaction connection. */
  withDb?(db: DbExecutor): HcsRelay;
  createTopic(options: {
    memo: string;
    submitKey?: boolean;
    adminKey?: boolean;
  }): Promise<TopicId>;
  submit(topicId: TopicId, payload: Bytes, options?: { maxChunks?: number }): Promise<SubmitResult>;
  getChunks(
    topicId: TopicId,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<RawChunk[]>;
  getAccountKey(account: string): Promise<AccountKey>;
  close(): Promise<void>;
}
