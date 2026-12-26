import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isValidLedgerSpan } from "@gram/protocol";
import { CHUNK_REASSEMBLY_TIMEOUT_MS, ChunkReassembler, reassembleChunks } from "../src/index.js";
import { bytes, chunk } from "./helpers.js";

describe("ChunkReassembler", () => {
  it("reassembles a single-chunk message and keys identity by lastSeq", () => {
    const messages = reassembleChunks([
      chunk({ sequenceNumber: 1, payload: bytes("hello"), initialTransactionId: "tx-1" }),
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.firstSeq).toBe(1);
    expect(messages[0]?.lastSeq).toBe(1);
    expect(messages[0]?.payload).toEqual(bytes("hello"));
    expect(messages[0] && "messageId" in messages[0]).toBe(false);
  });

  it("reassembles interleaved chunks and does not treat span length as chunk count", () => {
    // A at 2 and 4, B at 3. Spec §7.3 example.
    const messages = reassembleChunks([
      chunk({
        sequenceNumber: 2,
        payload: bytes("A1"),
        initialTransactionId: "tx-a",
        chunkNumber: 1,
        chunkTotal: 2,
      }),
      chunk({
        sequenceNumber: 3,
        payload: bytes("B"),
        initialTransactionId: "tx-b",
        chunkNumber: 1,
        chunkTotal: 1,
      }),
      chunk({
        sequenceNumber: 4,
        payload: bytes("A2"),
        initialTransactionId: "tx-a",
        chunkNumber: 2,
        chunkTotal: 2,
      }),
    ]);
    const a = messages.find((message) => message.lastSeq === 4);
    const b = messages.find((message) => message.lastSeq === 3);
    expect(a?.firstSeq).toBe(2);
    expect(a?.lastSeq).toBe(4);
    expect(a?.payload).toEqual(bytes("A1A2"));
    expect((a?.lastSeq ?? 0) - (a?.firstSeq ?? 0) + 1).not.toBe(2);
    expect(isValidLedgerSpan(a?.firstSeq ?? 0, a?.lastSeq ?? 0)).toBe(true);
    expect(b?.firstSeq).toBe(3);
    expect(b?.payload).toEqual(bytes("B"));
    expect(a?.consensusTimestamp).toBe("1700000000.000000004");
  });

  it("tolerates out-of-order arrival", () => {
    const reassembler = new ChunkReassembler();
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 3,
          payload: bytes("C"),
          initialTransactionId: "tx",
          chunkNumber: 3,
          chunkTotal: 3,
        }),
      ),
    ).toBeNull();
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 1,
          payload: bytes("A"),
          initialTransactionId: "tx",
          chunkNumber: 1,
          chunkTotal: 3,
        }),
      ),
    ).toBeNull();
    const done = reassembler.push(
      chunk({
        sequenceNumber: 2,
        payload: bytes("B"),
        initialTransactionId: "tx",
        chunkNumber: 2,
        chunkTotal: 3,
      }),
    );
    expect(done?.payload).toEqual(bytes("ABC"));
    expect(done?.firstSeq).toBe(1);
    expect(done?.lastSeq).toBe(3);
    expect(done?.consensusTimestamp).toBe("1700000000.000000003");
  });

  it("ignores duplicate sequences and duplicate chunk numbers", () => {
    const reassembler = new ChunkReassembler();
    const first = chunk({
      sequenceNumber: 1,
      payload: bytes("A"),
      initialTransactionId: "tx",
      chunkNumber: 1,
      chunkTotal: 2,
    });
    expect(reassembler.push(first)).toBeNull();
    expect(reassembler.push(first)).toBeNull();
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 9,
          payload: bytes("A-dup"),
          initialTransactionId: "tx",
          chunkNumber: 1,
          chunkTotal: 2,
        }),
      ),
    ).toBeNull();
    const done = reassembler.push(
      chunk({
        sequenceNumber: 2,
        payload: bytes("B"),
        initialTransactionId: "tx",
        chunkNumber: 2,
        chunkTotal: 2,
      }),
    );
    expect(done?.payload).toEqual(bytes("AB"));
  });

  it("drops an incomplete set after 5 minutes", () => {
    let now = 1_000;
    const reassembler = new ChunkReassembler({ now: () => now });
    reassembler.push(
      chunk({
        sequenceNumber: 1,
        payload: bytes("A"),
        initialTransactionId: "tx",
        chunkNumber: 1,
        chunkTotal: 2,
      }),
    );
    expect(reassembler.pendingCount()).toBe(1);
    now += CHUNK_REASSEMBLY_TIMEOUT_MS - 1;
    expect(reassembler.pendingCount()).toBe(1);
    now += 1;
    expect(reassembler.pendingCount()).toBe(0);
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 1,
          payload: bytes("A"),
          initialTransactionId: "tx",
          chunkNumber: 1,
          chunkTotal: 2,
        }),
      ),
    ).toBeNull();
    const done = reassembler.push(
      chunk({
        sequenceNumber: 2,
        payload: bytes("B"),
        initialTransactionId: "tx",
        chunkNumber: 2,
        chunkTotal: 2,
      }),
    );
    expect(done?.payload).toEqual(bytes("AB"));
    expect(done?.lastSeq).toBe(2);
  });

  it("uses min/max sequence numbers when chunks reach consensus out of chunkNumber order", () => {
    const swapped = reassembleChunks([
      chunk({
        sequenceNumber: 10,
        payload: bytes("B"),
        initialTransactionId: "tx-swap",
        chunkNumber: 2,
        chunkTotal: 2,
        consensusTimestamp: "1700000000.000000010",
      }),
      chunk({
        sequenceNumber: 11,
        payload: bytes("A"),
        initialTransactionId: "tx-swap",
        chunkNumber: 1,
        chunkTotal: 2,
        consensusTimestamp: "1700000000.000000011",
      }),
    ]);
    expect(swapped).toHaveLength(1);
    expect(swapped[0]?.firstSeq).toBe(10);
    expect(swapped[0]?.lastSeq).toBe(11);
    expect(swapped[0]?.consensusTimestamp).toBe("1700000000.000000011");
    expect(swapped[0]?.payload).toEqual(bytes("AB"));

    const middleLast = reassembleChunks([
      chunk({
        sequenceNumber: 10,
        payload: bytes("A"),
        initialTransactionId: "tx-mid",
        chunkNumber: 1,
        chunkTotal: 3,
        consensusTimestamp: "1700000000.000000010",
      }),
      chunk({
        sequenceNumber: 11,
        payload: bytes("C"),
        initialTransactionId: "tx-mid",
        chunkNumber: 3,
        chunkTotal: 3,
        consensusTimestamp: "1700000000.000000011",
      }),
      chunk({
        sequenceNumber: 12,
        payload: bytes("B"),
        initialTransactionId: "tx-mid",
        chunkNumber: 2,
        chunkTotal: 3,
        consensusTimestamp: "1700000000.000000012",
        payerAccountId: "0.0.9",
      }),
    ]);
    expect(middleLast[0]?.firstSeq).toBe(10);
    expect(middleLast[0]?.lastSeq).toBe(12);
    expect(middleLast[0]?.consensusTimestamp).toBe("1700000000.000000012");
    expect(middleLast[0]?.payerAccountId).toBe("0.0.9");
    expect(middleLast[0]?.payload).toEqual(bytes("ABC"));
  });

  it("ignores chunk totals above the Hedera cap and number > total", () => {
    const reassembler = new ChunkReassembler();
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 1,
          payload: bytes("x"),
          chunkNumber: 1,
          chunkTotal: Number.MAX_SAFE_INTEGER,
        }),
      ),
    ).toBeNull();
    expect(
      reassembler.push(
        chunk({
          sequenceNumber: 2,
          payload: bytes("y"),
          chunkNumber: 3,
          chunkTotal: 2,
        }),
      ),
    ).toBeNull();
    expect(reassembler.pendingCount()).toBe(0);
  });

  it("rejects a non-safe-integer sequence", () => {
    const reassembler = new ChunkReassembler();
    expect(() =>
      reassembler.push(
        chunk({
          sequenceNumber: Number.MAX_SAFE_INTEGER + 1,
          payload: bytes("x"),
        }),
      ),
    ).toThrow(/safe integers/);
  });

  it("reassembles shuffled unique chunks for random totals", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 20 }),
        (total, seed) => {
          const parts = Array.from({ length: total }, (_, i) =>
            chunk({
              sequenceNumber: i + 1,
              payload: new Uint8Array([seed, i]),
              initialTransactionId: "tx",
              chunkNumber: i + 1,
              chunkTotal: total,
            }),
          );
          const shuffled = [...parts].sort((left) => ((left.sequenceNumber * seed) % 7) - 4);
          const messages = reassembleChunks(shuffled);
          expect(messages).toHaveLength(1);
          expect(messages[0]?.firstSeq).toBe(1);
          expect(messages[0]?.lastSeq).toBe(total);
          expect(messages[0]?.payload.length).toBe(total * 2);
        },
      ),
      { numRuns: 50 },
    );
  });
});
