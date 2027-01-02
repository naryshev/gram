import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { WalletNotRespondingError } from "../src/adapters/wallet-connect.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { PAYMENT_LOCK_UNAVAILABLE_MESSAGE } from "../src/lib/payment-lock.js";
import { markPaymentConfirmed } from "../src/lib/payment-pending.js";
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

async function pair() {
  const postControl = { failPosts: false };
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const keys: Record<string, string> = {
    "0.0.100": aliceKey.publicKey.toStringRaw(),
    "0.0.200": bobKey.publicKey.toStringRaw(),
    "0.0.300": bobKey.publicKey.toStringRaw(),
  };
  let executes = 0;
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      const keyHex = keys[accountId];
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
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
  };
  const wallet = (accountId: string, key: typeof aliceKey, hang: boolean) =>
    createMemorySession({
      accountId,
      async signMessage(message: string) {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
      async executeTransaction() {
        executes += 1;
        if (hang) throw new WalletNotRespondingError();
        return { transactionId: `${accountId}@1.1` };
      },
    });
  const fake = createFakeV1();
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (postControl.failPosts && (init?.method ?? "GET").toUpperCase() === "POST" && url.includes("/messages")) {
      return new Response(JSON.stringify({ error: { code: "UNAVAILABLE", message: "down" } }), { status: 503 });
    }
    return fake.fetch(input, init);
  };
  const alice = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions({ ...fake, fetch: fetchImpl }));
  const bob = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
  await alice.ensureReady(wallet("0.0.100", aliceKey, true), { explicitDeviceLink: true });
  await bob.ensureReady(wallet("0.0.200", bobKey, true), { explicitDeviceLink: true });
  await alice.openPeer("0.0.200");
  await bob.openPeer("0.0.100");
  return { alice, bob, executes: () => executes, postControl };
}

describe("payment round 3", () => {
  it("lets the recipient pay back while an incoming payment is pending", async () => {
    const { alice, bob, executes } = await pair();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    await bob.pollInbox();
    const thread = await bob.loadThread("0.0.100");
    expect(thread.some((bubble) => bubble.amount && bubble.paymentStatus !== "confirmed")).toBe(true);
    await expect(bob.sendHbar("0.0.100", 50_000_000n)).rejects.toThrow(/Wallet not responding/);
    expect(executes()).toBe(2);
  }, 30_000);

  it("refuses payment sends when Web Locks are unavailable", async () => {
    const { alice } = await pair();
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(PAYMENT_LOCK_UNAVAILABLE_MESSAGE);
  }, 20_000);

  it("does not send a different amount while an earlier payment is confirming", async () => {
    const { alice } = await pair();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    await expect(alice.sendHbar("0.0.200", 200_000_000n)).rejects.toThrow(/may have gone through|new amount was not sent/);
  }, 20_000);

  it("does not prompt the wallet when posting the pending message fails", async () => {
    const { alice, executes, postControl } = await pair();
    postControl.failPosts = true;
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow();
    expect(executes()).toBe(0);
  }, 20_000);

  it("refuses to prompt the wallet when there is no encrypted thread", async () => {
    const { alice, executes } = await pair();
    const before = executes();
    await expect(alice.sendHbar("0.0.300", 100_000_000n)).rejects.toThrow();
    expect(executes()).toBe(before);
  }, 20_000);

  it("shows the recipient a pending payment before the mirror confirms it", async () => {
    const { alice, bob } = await pair();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    await bob.pollInbox();
    const thread = await bob.loadThread("0.0.100");
    const payment = thread.find((bubble) => bubble.amount);
    expect(payment?.paymentStatus).not.toBe("confirmed");
    expect(payment?.amount).toBeTruthy();
  }, 30_000);

  it("asks before sending again when storage was cleared during mirror lag", async () => {
    const { alice, executes } = await pair();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    localStorage.removeItem("gram-pending-payments:0.0.100");
    localStorage.removeItem("gram-bubbles:0.0.100");
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/already sent/);
    expect(executes()).toBe(1);
  }, 20_000);

  it("asks before sending again after the pending bubble was dismissed and the row deleted", async () => {
    const { alice, executes } = await pair();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    const pending = (await alice.loadThread("0.0.200")).find((bubble) => bubble.transactionId);
    if (pending?.transactionId) alice.dismissPayment?.("0.0.200", pending.transactionId);
    localStorage.removeItem("gram-pending-payments:0.0.100");
    const again = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    expect(executes()).toBe(1);
    if (again instanceof Error) expect(again.message).toMatch(/already sent|not responding|confirming|may have gone through/i);
  }, 20_000);

  it("keeps the failed row when Retry needs confirmation", async () => {
    const { alice } = await pair();
    const { persistPendingPayment, getPendingPayment } = await import("../src/lib/payment-pending.js");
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
    const { rememberRecentPayment } = await import("../src/lib/payment-pending.js");
    rememberRecentPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: "0.0.100@1700000001.1",
      tinybars: "100000000",
      createdAt: Date.now(),
    });
    await expect(alice.retryPayment?.("0.0.200", "0.0.100@1700000000.1")).rejects.toThrow(/may have gone through|already sent/);
    expect(getPendingPayment("0.0.100", "0.0.100@1700000000.1")?.status).toBe("failed");
  }, 20_000);

  it("keeps a same-thread confirmation recorded for that thread only", () => {
    expect(markPaymentConfirmed("0.0.200", "0.0.100@1700000100.1", "0.0.100")).toBe(true);
    expect(markPaymentConfirmed("0.0.200", "0.0.100@1700000100.1", "0.0.300")).toBe(false);
  });
});
