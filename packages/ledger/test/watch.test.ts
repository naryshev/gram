import { describe, expect, it } from "vitest";
import type { LedgerMessage } from "@gram/protocol";
import { FakeLedger, detectSequenceGaps } from "../src/index.js";
import { payloadOf } from "./helpers.js";

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for watch");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("watch gap detection and backfill", () => {
  it("delivers messages in lastSeq order, including a multi-chunk lastSeq that is not previous+1", async () => {
    const ledger = new FakeLedger({ chunkSize: 4, watch: { pollIntervalMs: 5 } });
    const topic = await ledger.createTopic({ memo: "t" });
    const received: LedgerMessage[] = [];
    const stop = ledger.watch(topic, { afterSequence: 0 }, (message) => received.push(message));
    await ledger.submit(topic, payloadOf(3, 1));
    await ledger.submit(topic, payloadOf(8, 2));
    await waitFor(() => received.length === 2);
    stop();
    expect(received.map((message) => message.lastSeq)).toEqual([1, 3]);
    expect(received[1]?.firstSeq).toBe(2);
    expect(received[1]?.lastSeq).toBe(3);
  });

  it("detects a dropped chunk as a raw gap and backfills after reveal", async () => {
    const ledger = new FakeLedger({ watch: { pollIntervalMs: 5 } });
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submit(topic, payloadOf(2, 1));
    await ledger.submit(topic, payloadOf(2, 2));
    await ledger.submit(topic, payloadOf(2, 3));
    ledger.dropSequence(topic, 2);

    const visible = await ledger.getChunks(topic);
    expect(
      detectSequenceGaps(
        visible.map((chunk) => chunk.sequenceNumber),
        0,
      ),
    ).toEqual([2]);

    const received: LedgerMessage[] = [];
    const stop = ledger.watch(topic, { afterSequence: 0 }, (message) => received.push(message));
    await waitFor(() => received.length === 1);
    expect(received[0]?.lastSeq).toBe(1);

    ledger.revealSequence(topic, 2);
    await waitFor(() => received.length === 3);
    stop();
    expect(received.map((message) => message.lastSeq)).toEqual([1, 2, 3]);
    expect(new Set(received.map((message) => message.lastSeq)).size).toBe(3);
  });

  it("recovers from reorder plus a 10% drop without loss or duplication", async () => {
    const ledger = new FakeLedger({
      reorder: true,
      dropRate: 0.1,
      watch: { pollIntervalMs: 5 },
    });
    const topic = await ledger.createTopic({ memo: "t" });
    for (let i = 0; i < 20; i++) {
      await ledger.submit(topic, payloadOf(2, i + 1));
    }
    const received: LedgerMessage[] = [];
    const stop = ledger.watch(topic, { afterSequence: 0 }, (message) => received.push(message));
    await new Promise((resolve) => setTimeout(resolve, 40));
    ledger.setDropRate(0);
    ledger.revealAll(topic);
    ledger.setReorder(false);
    await waitFor(() => received.length === 20, 2000);
    stop();
    expect(received.map((message) => message.lastSeq)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it("does not treat an interleaved span as a filled gap", async () => {
    const ledger = new FakeLedger({ chunkSize: 4, watch: { pollIntervalMs: 5 } });
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submitInterleaved(topic, [payloadOf(8, 1), payloadOf(4, 2)]);
    ledger.dropSequence(topic, 2);
    const visible = (await ledger.getChunks(topic)).map((chunk) => chunk.sequenceNumber);
    expect(visible).toEqual([1, 3]);
    expect(detectSequenceGaps(visible, 0)).toEqual([2]);

    const received: LedgerMessage[] = [];
    const stop = ledger.watch(topic, { afterSequence: 0 }, (message) => received.push(message));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(received).toHaveLength(0);

    ledger.revealSequence(topic, 2);
    await waitFor(() => received.length === 2);
    stop();
    expect(received.map((message) => message.lastSeq)).toEqual([2, 3]);
  });
});
