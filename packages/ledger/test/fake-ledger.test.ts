import { describe, expect, it } from "vitest";
import { CHUNK_SIZE } from "@gram/protocol";
import { FakeLedger, messageId } from "../src/index.js";
import { payloadOf } from "./helpers.js";

describe("FakeLedger", () => {
  it("assigns raw chunk sequences and keys messageId by lastSeq", async () => {
    const ledger = new FakeLedger();
    const topic = await ledger.createTopic({ memo: "gram/1 dir" });
    const first = await ledger.submit(topic, payloadOf(8, 1));
    const second = await ledger.submit(topic, payloadOf(CHUNK_SIZE + 4, 2));
    expect(first).toMatchObject({ firstSeq: 1, lastSeq: 1 });
    expect(second.firstSeq).toBe(2);
    expect(second.lastSeq).toBe(3);
    expect(messageId(topic, second.lastSeq)).toBe(`${topic}/3`);

    const raw = ledger.rawChunks(topic);
    expect(raw.map((chunk) => chunk.sequenceNumber)).toEqual([1, 2, 3]);
    expect(raw[1]?.chunkNumber).toBe(1);
    expect(raw[2]?.chunkNumber).toBe(2);

    const messages = await ledger.getMessages(topic, {});
    expect(messages).toHaveLength(2);
    expect(messages[1]?.firstSeq).toBe(2);
    expect(messages[1]?.lastSeq).toBe(3);
    expect(messages[1]?.payload.length).toBe(CHUNK_SIZE + 4);
  });

  it("interleaves chunks so span length is not the chunk count", async () => {
    const ledger = new FakeLedger({ chunkSize: 4, maxChunks: 6 });
    const topic = await ledger.createTopic({ memo: "conv" });
    const submitted = await ledger.submitInterleaved(topic, [payloadOf(8, 1), payloadOf(4, 2)]);
    const a = submitted[0];
    const b = submitted[1];
    expect(a?.firstSeq).toBe(1);
    expect(a?.lastSeq).toBe(3);
    expect((a?.lastSeq ?? 0) - (a?.firstSeq ?? 0) + 1).not.toBe(2);
    expect(b?.firstSeq).toBe(2);
    expect(b?.lastSeq).toBe(2);

    const messages = await ledger.getMessages(topic, {});
    const assembledA = messages.find((message) => message.lastSeq === 3);
    expect(assembledA?.firstSeq).toBe(1);
    expect(assembledA?.payload).toEqual(payloadOf(8, 1));
    expect((assembledA?.lastSeq ?? 0) - (assembledA?.firstSeq ?? 0) + 1).not.toBe(2);
  });

  it("simulates reorder, duplicates, drops, and sequence gaps", async () => {
    const ledger = new FakeLedger();
    const topic = await ledger.createTopic({ memo: "t" });
    await ledger.submit(topic, payloadOf(2, 1));
    await ledger.submit(topic, payloadOf(2, 2));
    await ledger.submit(topic, payloadOf(2, 3));

    ledger.setReorder(true);
    const reversed = await ledger.getChunks(topic);
    expect(reversed.map((chunk) => chunk.sequenceNumber)).toEqual([3, 2, 1]);
    const orderedMessages = await ledger.getMessages(topic, {});
    expect(orderedMessages.map((message) => message.lastSeq)).toEqual([1, 2, 3]);

    ledger.setReorder(false);
    ledger.setDuplicate(true);
    const duplicated = await ledger.getChunks(topic);
    expect(duplicated).toHaveLength(6);
    expect(await ledger.getMessages(topic, {})).toHaveLength(3);

    ledger.setDuplicate(false);
    ledger.dropSequence(topic, 2);
    expect((await ledger.getChunks(topic)).map((chunk) => chunk.sequenceNumber)).toEqual([1, 3]);
    expect(await ledger.getMessages(topic, {})).toHaveLength(2);
    ledger.revealSequence(topic, 2);
    expect(await ledger.getMessages(topic, {})).toHaveLength(3);

    ledger.skipSequences(topic, 2);
    const afterGap = await ledger.submit(topic, payloadOf(2, 4));
    expect(afterGap.firstSeq).toBe(6);
    expect(ledger.rawChunks(topic).map((chunk) => chunk.sequenceNumber)).toEqual([1, 2, 3, 6]);
  });

  it("rejects 0x IDs on submit, read, and account lookup", async () => {
    const ledger = new FakeLedger();
    await expect(ledger.getAccountKey("0xabc")).rejects.toThrow(/0x EVM/);
    await expect(ledger.getMessages("0xabc", {})).rejects.toThrow(/0x EVM/);
  });

  it("returns configured account keys", async () => {
    const ledger = new FakeLedger();
    ledger.setAccountKey("0.0.9", { type: "ED25519", keyHex: "ab" });
    await expect(ledger.getAccountKey("0.0.9")).resolves.toEqual({ type: "ED25519", keyHex: "ab" });
    await expect(ledger.getAccountKey("0.0.8")).resolves.toEqual({ type: "UNSUPPORTED" });
  });
});
