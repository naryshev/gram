import { describe, expect, it } from "vitest";
import { paymentMatchesTransfer, receiptPredatesThread } from "../src/lib/hcs.js";
import { reassembleTopicMessages } from "../src/lib/mirror.js";
import { frameWelcomeForTopic } from "../src/lib/mls-chat.js";
import { decodeAppMessage, encodePaymentMessage, encodeTextMessage } from "../src/lib/app-message.js";

describe("HBAR receipt checks and HCS reassembly", () => {
  it("accepts a SUCCESS transfer with matching sender, recipient, and tinybars", () => {
    expect(
      paymentMatchesTransfer(
        {
          result: "SUCCESS",
          transfers: [
            { account: "0.0.1", tinybars: -100_000_000n },
            { account: "0.0.2", tinybars: 100_000_000n },
          ],
        },
        "0.0.1",
        "0.0.2",
        100_000_000n,
      ),
    ).toBe(true);
  });

  it("sums split transfer rows for the same account", () => {
    expect(
      paymentMatchesTransfer(
        {
          result: "SUCCESS",
          transfers: [
            { account: "0.0.1", tinybars: -40_000_000n },
            { account: "0.0.1", tinybars: -60_000_000n },
            { account: "0.0.2", tinybars: 100_000_000n },
          ],
        },
        "0.0.1",
        "0.0.2",
        100_000_000n,
      ),
    ).toBe(true);
  });

  it("rejects a receipt whose consensus time predates the thread", () => {
    expect(receiptPredatesThread("10.000000000", "20.000000000")).toBe(true);
    expect(receiptPredatesThread("20.000000001", "20.000000000")).toBe(false);
  });

  it("rejects a pay-looking receipt that did not succeed", () => {
    expect(
      paymentMatchesTransfer(
        {
          result: "INSUFFICIENT_ACCOUNT_BALANCE",
          transfers: [
            { account: "0.0.1", tinybars: -100_000_000n },
            { account: "0.0.2", tinybars: 100_000_000n },
          ],
        },
        "0.0.1",
        "0.0.2",
        100_000_000n,
      ),
    ).toBe(false);
  });

  it("reassembles interleaved HCS chunks and drops an incomplete set", () => {
    const messages = reassembleTopicMessages("0.0.9", [
      {
        sequence_number: 1,
        consensus_timestamp: "1.000000001",
        message: btoa("aa"),
        chunk_info: { initial_transaction_id: "tx-a", number: 1, total: 2 },
      },
      {
        sequence_number: 2,
        consensus_timestamp: "1.000000002",
        message: btoa("bb"),
        chunk_info: { initial_transaction_id: "tx-b", number: 1, total: 1 },
      },
      {
        sequence_number: 3,
        consensus_timestamp: "1.000000003",
        message: btoa("cc"),
        chunk_info: { initial_transaction_id: "tx-a", number: 2, total: 2 },
      },
      {
        sequence_number: 4,
        consensus_timestamp: "1.000000004",
        message: btoa("dd"),
        chunk_info: { initial_transaction_id: "tx-c", number: 1, total: 2 },
      },
    ]);
    expect(messages).toHaveLength(2);
    const joined = messages.find((message) => message.lastSeq === 3);
    const single = messages.find((message) => message.lastSeq === 2);
    expect(joined?.firstSeq).toBe(1);
    expect(new TextDecoder().decode(joined?.payload)).toBe("aacc");
    expect(new TextDecoder().decode(single?.payload)).toBe("bb");
  });

  it("does not treat pay: plaintext as a payment receipt", () => {
    const decoded = decodeAppMessage(new TextEncoder().encode("pay:10000"));
    expect(decoded).toEqual({ t: "text", body: "pay:10000" });
    const payment = decodeAppMessage(encodePaymentMessage("0.0.1@1.2", 5n));
    expect(payment).toMatchObject({ t: "hbar", transactionId: "0.0.1@1.2", tinybars: "5" });
    const testnet = decodeAppMessage(
      new TextEncoder().encode(
        JSON.stringify({ v: 1, t: "hbar", id: "p1", transactionId: "0.0.1@1.2", tinybars: "5", network: "testnet" }),
      ),
    );
    expect(testnet).toBeNull();
    const text = decodeAppMessage(encodeTextMessage("hello"));
    expect(text).toMatchObject({ t: "text", body: "hello" });
  });

  it("rejects an oversized Welcome when no blob store is configured", () => {
    const welcome = new Uint8Array(7000);
    const tree = new Uint8Array(100);
    expect(() => frameWelcomeForTopic("0.0.42", welcome, tree)).toThrow(/blob store/);
  });
});
