import { FakeLedger, type AccountKey, type RawChunk } from "@gram/ledger";
import type { Bytes, TopicId } from "@gram/protocol";
import type { HcsRelay, SubmitResult } from "./types.js";

export class FakeHcsRelay implements HcsRelay {
  readonly ledger: FakeLedger;

  constructor(ledger: FakeLedger = new FakeLedger()) {
    this.ledger = ledger;
  }

  static withWallClock(): FakeHcsRelay {
    return new FakeHcsRelay(new FakeLedger({ wallClock: true }));
  }

  setAccountKey(account: string, key: AccountKey): void {
    this.ledger.setAccountKey(account, key);
  }

  createTopic(options: {
    memo: string;
    submitKey?: boolean;
    adminKey?: boolean;
  }): Promise<TopicId> {
    return this.ledger.createTopic(options);
  }

  submit(topicId: TopicId, payload: Bytes, options?: { maxChunks?: number }): Promise<SubmitResult> {
    return this.ledger.submit(topicId, payload, options);
  }

  getChunks(
    topicId: TopicId,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<RawChunk[]> {
    return this.ledger.getChunks(topicId, options);
  }

  getAccountKey(account: string): Promise<AccountKey> {
    return this.ledger.getAccountKey(account);
  }

  async close(): Promise<void> {
    return;
  }
}
