import type { AccountId, Bytes, LedgerMessage, TopicId } from "@gram/protocol";
import { parseAccountId } from "../lib/account.js";
import type { FakeLedger } from "./interfaces.js";

interface StoredMessage {
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
  payload: Bytes;
}

/**
 * In-memory stand-in for Chain's `FakeLedger`. Implements the §11.3
 * `MirrorReader` + `HederaSubmitter` surface so the client is not blocked.
 */
export function createDemoLedger(): FakeLedger {
  const topics = new Map<TopicId, StoredMessage[]>();
  const watchers = new Map<TopicId, Set<(m: LedgerMessage) => void>>();
  let nextTopic = 8000;
  let clock = 1_700_000_000;

  function requireTopic(topicId: TopicId): StoredMessage[] {
    const parsed = parseAccountId(topicId);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }
    const existing = topics.get(parsed.accountId);
    if (existing) return existing;
    const created: StoredMessage[] = [];
    topics.set(parsed.accountId, created);
    return created;
  }

  function toLedger(topicId: TopicId, row: StoredMessage): LedgerMessage {
    return {
      topicId,
      firstSeq: row.firstSeq,
      lastSeq: row.lastSeq,
      consensusTimestamp: row.consensusTimestamp,
      payload: new Uint8Array(row.payload),
    };
  }

  return {
    async getAccountKey(account: AccountId) {
      const parsed = parseAccountId(account);
      if (!parsed.ok) {
        throw new Error(parsed.message);
      }
      return { type: "ED25519", keyHex: "11".repeat(32) };
    },

    async getMessages(topicId, options) {
      const rows = requireTopic(topicId);
      const after = options.afterSequence ?? 0;
      const limit = options.limit ?? 100;
      return rows.filter((row) => row.lastSeq > after).slice(0, limit).map((row) => toLedger(topicId, row));
    },

    watch(topicId, from, cb) {
      requireTopic(topicId);
      const set = watchers.get(topicId) ?? new Set();
      set.add(cb);
      watchers.set(topicId, set);
      const rows = topics.get(topicId) ?? [];
      for (const row of rows) {
        if (row.lastSeq > from.afterSequence) cb(toLedger(topicId, row));
      }
      return () => {
        set.delete(cb);
      };
    },

    async createTopic() {
      nextTopic += 1;
      const topicId = `0.0.${nextTopic}`;
      topics.set(topicId, []);
      return topicId;
    },

    async submit(topicId, payload) {
      const rows = requireTopic(topicId);
      const seq = rows.length + 1;
      clock += 1;
      const row: StoredMessage = {
        firstSeq: seq,
        lastSeq: seq,
        consensusTimestamp: `${clock}.000000001`,
        payload: new Uint8Array(payload),
      };
      rows.push(row);
      const message = toLedger(topicId, row);
      for (const cb of watchers.get(topicId) ?? []) cb(message);
      return {
        firstSeq: row.firstSeq,
        lastSeq: row.lastSeq,
        consensusTimestamp: row.consensusTimestamp,
      };
    },
  };
}
