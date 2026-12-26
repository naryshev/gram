import { describe, expect, it } from "vitest";
import type { LedgerMessage } from "@gram/protocol";
import {
  CHUNK_REASSEMBLY_TIMEOUT_MS,
  ChunkReassembler,
  FakeLedger,
  LedgerError,
  parseMirrorChunk,
  syncTopic,
  watchTopic,
} from "../src/index.js";
import type { ChunkReader, RawChunk } from "../src/index.js";
import { bytes, chunk, payloadOf } from "./helpers.js";

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("PR #5 review regressions", () => {
  it("parseMirrorChunk rejects number > total and oversized totals", () => {
    expect(() =>
      parseMirrorChunk("0.0.50", {
        consensus_timestamp: "1.0",
        message: "YQ==",
        sequence_number: 1,
        chunk_info: { initial_transaction_id: "tx", number: 3, total: 2 },
      }),
    ).toThrow(/number exceeds/);
    expect(() =>
      parseMirrorChunk("0.0.50", {
        consensus_timestamp: "1.0",
        message: "YQ==",
        sequence_number: 1,
        chunk_info: { initial_transaction_id: "tx", number: 1, total: 21 },
      }),
    ).toThrow(/exceeds 20/);
  });

  it("watch advances past a poison chunk instead of stalling", async () => {
    const rows: RawChunk[] = [
      chunk({ sequenceNumber: 1, payload: bytes("ok"), initialTransactionId: "tx-1" }),
      {
        ...chunk({ sequenceNumber: 2, payload: bytes("bad"), initialTransactionId: "tx-bad" }),
        ignored: true,
      },
      chunk({ sequenceNumber: 3, payload: bytes("ok2"), initialTransactionId: "tx-3" }),
    ];
    const reader: ChunkReader = {
      async getChunks(_topic, options = {}) {
        const after = options.afterSequence ?? 0;
        const until = options.untilSequence ?? Number.POSITIVE_INFINITY;
        return rows.filter((row) => row.sequenceNumber > after && row.sequenceNumber <= until);
      },
    };
    const received: LedgerMessage[] = [];
    const stop = watchTopic(
      reader,
      "0.0.50",
      { afterSequence: 0 },
      (message) => received.push(message),
      {
        pollIntervalMs: 5,
      },
    );
    await waitFor(() => received.length === 2);
    stop();
    expect(received.map((message) => message.lastSeq)).toEqual([1, 3]);
  });

  it("backfills only the missing range and prunes known sequences", async () => {
    const ledger = new FakeLedger();
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submit(topic, payloadOf(2, 1));
    await ledger.submit(topic, payloadOf(2, 2));
    await ledger.submit(topic, payloadOf(2, 3));
    ledger.dropSequence(topic, 2);

    const calls: Array<{ after?: number; until?: number }> = [];
    const reader: ChunkReader = {
      async getChunks(id, options = {}) {
        calls.push({ after: options.afterSequence, until: options.untilSequence });
        return ledger.getChunks(id, options);
      },
    };
    const known = new Map<number, RawChunk>();
    const reassembler = new ChunkReassembler();
    const first = await syncTopic(reader, topic, 0, reassembler, known);
    expect(first.cursor).toBe(1);
    expect(first.gaps).toEqual([{ start: 2, end: 2 }]);
    expect(calls.some((call) => call.until === 2)).toBe(true);
    expect(known.has(1)).toBe(false);

    ledger.revealSequence(topic, 2);
    const second = await syncTopic(reader, topic, first.cursor, reassembler, known);
    expect(second.cursor).toBe(3);
    expect(second.messages.map((message) => message.lastSeq)).toEqual([2, 3]);
    expect(known.size).toBe(0);
  });

  it("reassembles a chunk set after hide, 5-minute expire, and reveal", async () => {
    let now = 1_000;
    const ledger = new FakeLedger({ chunkSize: 4 });
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submit(topic, payloadOf(8, 1));
    await ledger.submit(topic, payloadOf(2, 2));
    ledger.dropSequence(topic, 2);

    const reassembler = new ChunkReassembler({
      now: () => now,
      timeoutMs: CHUNK_REASSEMBLY_TIMEOUT_MS,
    });
    const known = new Map<number, RawChunk>();
    const first = await syncTopic(ledger, topic, 0, reassembler, known);
    expect(first.messages.map((message) => message.lastSeq)).toEqual([]);
    expect(reassembler.pendingCount()).toBe(1);
    expect(first.cursor).toBe(0);

    now += CHUNK_REASSEMBLY_TIMEOUT_MS;
    ledger.revealSequence(topic, 2);
    const second = await syncTopic(ledger, topic, first.cursor, reassembler, known);
    expect(second.messages.map((message) => message.lastSeq)).toEqual([2, 3]);
    expect(second.messages[0]?.payload).toEqual(payloadOf(8, 1));
    expect(second.cursor).toBe(3);
  });

  it("records HTTP status on LedgerError for a missing account", async () => {
    const error = new LedgerError("mirror", "Mirror node returned 404", 404);
    expect(error.status).toBe(404);
  });

  it("compares FakeLedger afterTimestamp with consensus timestamp order", async () => {
    const ledger = new FakeLedger();
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submit(topic, payloadOf(2, 1));
    const raw = ledger.rawChunks(topic);
    const stamp = raw[0]?.consensusTimestamp;
    expect(stamp).toBeDefined();
    const later = await ledger.getChunks(topic, { afterTimestamp: stamp });
    expect(later).toHaveLength(0);
  });
});
