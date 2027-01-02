import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { setPaymentLockDeadlineMs, PAYMENT_LOCK_DEADLINE_MS } from "../src/lib/payment-lock.js";
import { getPendingPayment, persistPendingPayment } from "../src/lib/payment-pending.js";
import { clearAccountLocalData } from "../src/lib/multi-account.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function stores(): (name: string) => KeyStore {
  const map = new Map<string, KeyStore>();
  return (name) => {
    const existing = map.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    map.set(name, created);
    return created;
  };
}

afterEach(() => {
  setPaymentLockDeadlineMs(PAYMENT_LOCK_DEADLINE_MS);
});

async function readyPair(options?: {
  hangAccount?: boolean;
  hangWallet?: boolean;
  rejectWallet?: boolean;
  walletError?: boolean;
}) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const keys = {
    "0.0.100": aliceKey.publicKey.toStringRaw(),
    "0.0.200": bobKey.publicKey.toStringRaw(),
  };
  let executes = 0;
  let releaseAccount: (() => void) | undefined;
  let hangAccount = false;
  const accountGate = new Promise<void>((resolve) => {
    releaseAccount = resolve;
  });
  const lookedUp = new Set<string>();
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      if (hangAccount) await accountGate;
      const keyHex = keys[accountId as keyof typeof keys];
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction(transactionId) {
      lookedUp.add(transactionId);
      return null;
    },
    async listRecentCryptoTransfers() {
      return [];
    },
  };
  const session = (accountId: "0.0.100" | "0.0.200", key: typeof aliceKey) =>
    createMemorySession({
      accountId,
      async signMessage(message: string) {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
      async executeTransaction() {
        executes += 1;
        if (options?.rejectWallet) throw Object.assign(new Error("User rejected"), { code: 5000 });
        if (options?.walletError) throw new Error("Wallet not responding, reopen HashPack");
        if (options?.hangWallet) return new Promise(() => undefined);
        return { transactionId: `${accountId}@1.1` };
      },
    });
  const fake = createFakeV1();
  const alice = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
  const bob = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
  await alice.ensureReady(session("0.0.100", aliceKey), { explicitDeviceLink: true });
  await bob.ensureReady(session("0.0.200", bobKey), { explicitDeviceLink: true });
  await alice.openPeer("0.0.200");
  await bob.openPeer("0.0.100");
  if (options?.hangAccount) hangAccount = true;
  return {
    alice,
    bob,
    executes: () => executes,
    releaseAccount: () => releaseAccount?.(),
    lookedUp,
  };
}

describe("payment round 4", () => {
  it("lets only one of two concurrent retries prompt the wallet", async () => {
    const { alice, executes } = await readyPair({ walletError: true });
    const second = createChatService(
      {
        async getAccount(accountId) {
          return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex: "00" };
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
        async listRecentCryptoTransfers() {
          return [];
        },
      },
      "0.0.77",
      stores(),
      undefined,
      apiChatOptions(createFakeV1()),
    );
    persistPendingPayment("0.0.100", {
      transactionId: "0.0.100@1700000000.1",
      conversation: "0.0.200",
      tinybars: "100000000",
      from: "0.0.100",
      to: "0.0.200",
      network: "mainnet",
      createdAt: new Date().toISOString(),
      bubbleId: "pay-failed",
      posted: true,
      confirmed: false,
      status: "failed",
    });
    const confirmToken = (await import("../src/lib/payment-pending.js")).paymentConfirmGeneration("0.0.100", "0.0.200");
    await Promise.allSettled([
      alice.retryPayment?.("0.0.200", "0.0.100@1700000000.1", { confirmResend: true, confirmToken }),
      alice.retryPayment?.("0.0.200", "0.0.100@1700000000.1", { confirmResend: true, confirmToken }),
    ]);
    expect(executes()).toBe(1);
    expect(getPendingPayment("0.0.100", "0.0.100@1700000000.1")?.replacedBy).toBeTruthy();
    void second;
  }, 20_000);

  it("does not freeze a payment when the deadline fires before save", async () => {
    setPaymentLockDeadlineMs(30);
    const { alice, executes, releaseAccount } = await readyPair({ hangAccount: true });
    const send = alice.sendHbar("0.0.200", 100_000_000n);
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseAccount();
    await expect(send).rejects.toThrow(/timed out/);
    expect(executes()).toBe(0);
    expect(localStorage.getItem("gram-pending-payments:0.0.100")).toBeNull();
  }, 20_000);

  it("keeps the same transaction confirming when the wallet request outlasts the deadline", async () => {
    setPaymentLockDeadlineMs(40);
    const { alice, executes } = await readyPair({ hangWallet: true });
    const send = alice.sendHbar("0.0.200", 100_000_000n);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const rows = JSON.parse(localStorage.getItem("gram-pending-payments:0.0.100") ?? "[]") as Array<{
      status: string;
      transactionId: string;
    }>;
    expect(rows[0]?.status).toBe("confirming");
    expect(executes()).toBe(1);
    void send;
  }, 20_000);

  it("does not let stale failed bubbles starve a new pending payment", async () => {
    const { bob, lookedUp } = await readyPair();
    const failed = Array.from({ length: 8 }, (_, index) => ({
      id: `failed-${index}`,
      from: "0.0.100",
      amount: "1",
      tinybars: "100000000",
      transactionId: `0.0.100@170000000${index}.1`,
      paymentFrom: "0.0.100",
      paymentTo: "0.0.200",
      paymentStatus: "failed" as const,
      sequence: index + 1,
    }));
    localStorage.setItem(
      "gram-bubbles:0.0.200",
      JSON.stringify({
        "0.0.100": [
          ...failed,
          {
            id: "fresh",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: `0.0.100@${Math.floor(Date.now() / 1000)}.1`,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "pending",
            sequence: 20,
          },
        ],
      }),
    );
    const thread = await bob.loadThread("0.0.100");
    const fresh = thread.find((bubble) => bubble.id === "fresh");
    expect(fresh).toBeTruthy();
    expect(fresh?.paymentStatus).not.toBe("failed");
    expect([...lookedUp].some((id) => id.includes(String(Math.floor(Date.now() / 1000))))).toBe(true);
  }, 20_000);

  it("shows sender cancelled without trusting that status as the payment result", async () => {
    const { alice, bob } = await readyPair({ rejectWallet: true });
    await alice.sendHbar("0.0.200", 100_000_000n).catch(() => undefined);
    await bob.pollInbox();
    await bob.loadThread("0.0.100");
    await bob.pollInbox();
    const thread = await bob.loadThread("0.0.100");
    const payment = thread.find((bubble) => bubble.amount);
    expect(payment?.paymentStatus).not.toBe("confirmed");
    expect(payment?.paymentAdvisory).toBe("Sender cancelled");
  }, 20_000);

  it("clears recent payment markers on sign-out", () => {
    localStorage.setItem("gram-recent-payments:0.0.100", JSON.stringify([{ peer: "0.0.200" }]));
    clearAccountLocalData("0.0.100");
    expect(localStorage.getItem("gram-recent-payments:0.0.100")).toBeNull();
  });
});
