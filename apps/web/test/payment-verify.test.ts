import { describe, expect, it } from "vitest";
import { classifyPaymentFailure, mapMirrorPaymentResult } from "../src/lib/payment-errors.js";
import { parseTinybarsAmount } from "../src/lib/payment-ids.js";
import {
  confirmedPaymentConversation,
  hasConfirmedPayment,
  listPendingPayments,
  markPaymentConfirmed,
  markPaymentPosted,
  persistPendingPayment,
} from "../src/lib/payment-pending.js";
import { pollPaymentConfirmation } from "../src/lib/payment-confirm.js";
import { verifyPaymentClaim } from "../src/lib/payment-verify.js";
import type { MirrorClient, MirrorTransaction } from "../src/lib/mirror.js";

const receipt = (overrides: Partial<MirrorTransaction> = {}): MirrorTransaction => ({
  transactionId: "0.0.100-1700000000-123456789",
  entityId: null,
  consensusTimestamp: "1700000001.000000001",
  result: "SUCCESS",
  transfers: [
    { account: "0.0.100", tinybars: -100_000_000n },
    { account: "0.0.200", tinybars: 100_000_000n },
  ],
  ...overrides,
});

const claim = {
  transactionId: "0.0.100@1700000000.123456789",
  tinybars: "100000000",
  from: "0.0.100",
  to: "0.0.200",
  network: "mainnet",
  status: "confirmed",
};

describe("recipient payment verification", () => {
  it("confirms only when mirror SUCCESS transfers match sender, receiver, and amount", () => {
    expect(verifyPaymentClaim(claim, receipt()).status).toBe("confirmed");
  });

  it("rejects a tampered amount even if the sender marked the payment confirmed", () => {
    expect(verifyPaymentClaim({ ...claim, tinybars: "200000000" }, receipt()).status).toBe("unverified");
  });

  it("rejects a tampered sender or receiver", () => {
    expect(verifyPaymentClaim({ ...claim, from: "0.0.999" }, receipt()).status).toBe("unverified");
    expect(verifyPaymentClaim({ ...claim, to: "0.0.999" }, receipt()).status).toBe("unverified");
  });

  it("never treats a missing receipt as confirmed", () => {
    expect(verifyPaymentClaim(claim, null).status).toBe("pending");
  });

  it("rejects 0x accounts and non-integer tinybars", () => {
    expect(verifyPaymentClaim({ ...claim, from: "0xabc" }, receipt()).status).toBe("failed");
    expect(() => parseTinybarsAmount(1.5)).toThrow(/safe integer/);
    expect(() => parseTinybarsAmount(Number.MAX_SAFE_INTEGER + 1)).toThrow(/safe integer/);
  });
});

describe("payment confirmation polling", () => {
  it("backs off until the mirror returns SUCCESS, then stops", async () => {
    let calls = 0;
    const mirror = {
      async getTransaction() {
        calls += 1;
        return calls < 3 ? null : receipt();
      },
    } as unknown as MirrorClient;
    const sleeps: number[] = [];
    const result = await pollPaymentConfirmation({
      mirror,
      claim,
      timeoutMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result.status).toBe("confirmed");
    expect(calls).toBe(3);
    expect(sleeps[0]).toBe(400);
    expect(sleeps[1]).toBe(800);
  });

  it("times out as pending so the UI can show still confirming", async () => {
    let now = 0;
    const mirror = {
      async getTransaction() {
        return null;
      },
    } as unknown as MirrorClient;
    const result = await pollPaymentConfirmation({
      mirror,
      claim,
      timeoutMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    expect(result.status).toBe("pending");
  });
});

describe("payment failure mapping and idempotency", () => {
  it("maps reject, insufficient balance, timeout, and dead wallet distinctly", () => {
    expect(classifyPaymentFailure(new Error("User rejected")).kind).not.toBe("rejected");
    expect(classifyPaymentFailure(Object.assign(new Error("User rejected"), { code: 5000 })).kind).toBe("rejected");
    expect(classifyPaymentFailure(new Error("request cancelled")).kind).not.toBe("rejected");
    expect(classifyPaymentFailure(new Error("INSUFFICIENT_PAYER_BALANCE")).kind).toBe("insufficient");
    expect(classifyPaymentFailure(new Error("WalletConnect request timeout")).kind).toBe("timeout");
    expect(classifyPaymentFailure(new Error("Wallet not responding, reopen HashPack")).kind).toBe(
      "wallet_not_responding",
    );
    expect(mapMirrorPaymentResult("INSUFFICIENT_PAYER_BALANCE").kind).toBe("insufficient");
  });

  it("posts and confirms a tx id only once", () => {
    persistPendingPayment("0.0.100", {
      transactionId: "0.0.100@1700000000.123456789",
      conversation: "0.0.200",
      tinybars: "100000000",
      from: "0.0.100",
      to: "0.0.200",
      network: "mainnet",
      createdAt: new Date().toISOString(),
      bubbleId: "pay-1",
      posted: false,
      confirmed: false,
      status: "pending",
    });
    expect(markPaymentPosted("0.0.100", "0.0.100@1700000000.123456789")).toBe(true);
    expect(markPaymentPosted("0.0.100", "0.0.100-1700000000-123456789")).toBe(false);
    expect(markPaymentConfirmed("0.0.100", "0.0.100@1700000000.123456789")).toBe(true);
    expect(markPaymentConfirmed("0.0.100", "0.0.100-1700000000-123456789")).toBe(false);
    expect(hasConfirmedPayment("0.0.100", "0.0.100@1700000000.123456789")).toBe(true);
  });

  it("rejects a tampered pending row whose from is not the owning account", () => {
    localStorage.setItem(
      "gram-pending-payments:0.0.100",
      JSON.stringify([
        {
          transactionId: "0.0.100@1700000000.123456789",
          conversation: "0.0.300",
          tinybars: "100000000",
          from: "0.0.999",
          to: "0.0.300",
          network: "mainnet",
          createdAt: new Date().toISOString(),
          bubbleId: "pay-tampered",
          posted: false,
          confirmed: false,
          status: "pending",
        },
      ]),
    );
    expect(listPendingPayments("0.0.100")).toEqual([]);
  });

  it("records the thread that confirmed a tx id so a second thread is not treated as the same confirmation", () => {
    expect(markPaymentConfirmed("0.0.100", "0.0.100@1700000001.1", "0.0.200")).toBe(true);
    expect(confirmedPaymentConversation("0.0.100", "0.0.100@1700000001.1")).toBe("0.0.200");
    expect(markPaymentConfirmed("0.0.100", "0.0.100@1700000001.1", "0.0.300")).toBe(false);
    expect(confirmedPaymentConversation("0.0.100", "0.0.100@1700000001.1")).toBe("0.0.200");
  });
});
