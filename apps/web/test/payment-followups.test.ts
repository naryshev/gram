import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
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

describe("payment follow-ups", () => {
  it("does not prompt the wallet when the pending row disappears before the wallet request", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = {
      "0.0.100": aliceKey.publicKey.toStringRaw(),
      "0.0.200": bobKey.publicKey.toStringRaw(),
    };
    let executes = 0;
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        const keyHex = keys[accountId as keyof typeof keys];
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
    const session = (accountId: "0.0.100" | "0.0.200", key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
        async executeTransaction() {
          executes += 1;
          return { transactionId: `${accountId}@1.1` };
        },
      });
    const fake = createFakeV1();
    let wipeOnPaymentPost = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (wipeOnPaymentPost && (init?.method ?? "GET").toUpperCase() === "POST" && url.includes("/messages")) {
        localStorage.removeItem("gram-pending-payments:0.0.100");
      }
      return fake.fetch(input, init);
    };
    const alice = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions({ ...fake, fetch: fetchImpl }));
    const bob = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(session("0.0.100", aliceKey), { explicitDeviceLink: true });
    await bob.ensureReady(session("0.0.200", bobKey), { explicitDeviceLink: true });
    await alice.openPeer("0.0.200");
    wipeOnPaymentPost = true;
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/payment record was cleared/);
    expect(executes).toBe(0);
  }, 20_000);

  it("marks an orphaned sending bubble failed after expiry and then sends once", async () => {
    const { alice, executes } = await recipient({ walletError: true });
    const orphanId = "0.0.100@1700000000.1";
    localStorage.setItem(
      "gram-bubbles:0.0.100",
      JSON.stringify({
        "0.0.200": [
          {
            id: "orphan",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: orphanId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "sending",
            sending: true,
          },
        ],
      }),
    );
    const loaded = await alice.loadThread("0.0.200");
    const orphan = loaded.find((bubble) => bubble.id === "orphan");
    expect(orphan?.paymentStatus).toBe("failed");
    expect(orphan?.paymentError).toBe("Payment may not have gone through. Check before resending.");
    expect(orphan?.paymentError).not.toMatch(/NOT sent/);
    const prompt = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    await alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (prompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(executes()).toBe(1);
  }, 20_000);

  it("does not call a late orphan unsent, prompts a new send, and confirms when the mirror catches up", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 270;
    const orphanId = `0.0.100@${seconds}.1`;
    let landed = false;
    const { alice, executes } = await recipient({
      confirmIdNow: () => (landed ? orphanId : undefined),
    });
    localStorage.setItem(
      "gram-bubbles:0.0.100",
      JSON.stringify({
        "0.0.200": [
          {
            id: "late-orphan",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: orphanId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "confirming",
          },
        ],
      }),
    );
    const { rememberRecentPayment } = await import("../src/lib/payment-pending.js");
    rememberRecentPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: orphanId,
      tinybars: "100000000",
      createdAt: Date.now() - 270_000,
    });
    const waiting = await alice.loadThread("0.0.200");
    const bubble = waiting.find((row) => row.id === "late-orphan");
    expect(bubble?.paymentStatus).not.toBe("failed");
    expect(bubble?.paymentError ?? "").not.toMatch(/NOT sent/);
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
    landed = true;
    const confirmed = await alice.loadThread("0.0.200");
    expect(confirmed.find((row) => row.id === "late-orphan")?.paymentStatus).toBe("confirmed");
  }, 20_000);

  it("passes the pre-request check into the wallet adapter", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = {
      "0.0.100": aliceKey.publicKey.toStringRaw(),
      "0.0.200": bobKey.publicKey.toStringRaw(),
    };
    let executes = 0;
    let sawCheck = false;
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        const keyHex = keys[accountId as keyof typeof keys];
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
    const session = (accountId: "0.0.100" | "0.0.200", key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
        async executeTransaction(_bytes, options) {
          if (typeof options?.beforeRequest !== "function") {
            throw new Error("chat-service did not pass the pre-request check");
          }
          sawCheck = true;
          localStorage.removeItem("gram-pending-payments:0.0.100");
          options.beforeRequest();
          executes += 1;
          return { transactionId: `${accountId}@1.1` };
        },
      });
    const fake = createFakeV1();
    const alice = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    const bob = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(session("0.0.100", aliceKey), { explicitDeviceLink: true });
    await bob.ensureReady(session("0.0.200", bobKey), { explicitDeviceLink: true });
    await alice.openPeer("0.0.200");
    const failure = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    expect(sawCheck).toBe(true);
    expect(executes).toBe(0);
    expect(failure).toMatchObject({ paymentOutcome: "unsent" });
  }, 20_000);

  it("does not rewrite payment storage after another tab signs the account out", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { clearAccountLocalData } = await import("../src/lib/multi-account.js");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = {
      "0.0.100": aliceKey.publicKey.toStringRaw(),
      "0.0.200": bobKey.publicKey.toStringRaw(),
    };
    let executes = 0;
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        const keyHex = keys[accountId as keyof typeof keys];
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
    const session = (accountId: "0.0.100" | "0.0.200", key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
        async executeTransaction() {
          executes += 1;
          return { transactionId: `${accountId}@1.1` };
        },
      });
    const fake = createFakeV1();
    let signOutOnPost = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (signOutOnPost && (init?.method ?? "GET").toUpperCase() === "POST" && url.includes("/messages")) {
        clearAccountLocalData("0.0.100");
      }
      return fake.fetch(input, init);
    };
    const alice = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions({ ...fake, fetch: fetchImpl }));
    const bob = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(session("0.0.100", aliceKey), { explicitDeviceLink: true });
    await bob.ensureReady(session("0.0.200", bobKey), { explicitDeviceLink: true });
    await alice.openPeer("0.0.200");
    signOutOnPost = true;
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({ paymentOutcome: "unsent" });
    expect(executes).toBe(0);
    expect(localStorage.getItem("gram-pending-payments:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-bubbles:0.0.100")).toBeNull();
  }, 20_000);

  it("prompts a 540s send while the mirror still has no record of the orphan", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient();
    seedOrphan(orphanId);
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/may have gone through/);
    expect(executes()).toBe(0);
  }, 20_000);

  it("confirms an orphan found successful on lookup and does not send again", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient({ confirmId: orphanId });
    seedOrphan(orphanId);
    const sent = await alice.sendHbar("0.0.200", 100_000_000n);
    expect(executes()).toBe(0);
    expect(sent.status).toBe("confirmed");
    const thread = await alice.loadThread("0.0.200");
    expect(thread.find((bubble) => bubble.transactionId === orphanId)?.paymentStatus).toBe("confirmed");
  }, 20_000);

  it("prompts when the orphan mirror lookup errors", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient({ mirrorError: true });
    seedOrphan(orphanId);
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it("treats a definitive wallet reject code as not sent and leaves a broad rejection confirming", async () => {
    const rejected = await recipient({ rejectCode: 5000 });
    await expect(rejected.alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentOutcome: "unsent",
    });
    expect(rejected.executes()).toBe(1);

    localStorage.clear();
    const broad = await recipient({ rejectWallet: true });
    const sent = await broad.alice.sendHbar("0.0.200", 100_000_000n);
    expect(sent.status).toBe("confirming");
    expect(broad.executes()).toBe(1);
  }, 20_000);

  it("tells a direct orphan Retry to check HashScan without saying NOT sent", async () => {
    const { alice } = await recipient();
    const orphanId = "0.0.100@1700000000.1";
    seedOrphan(orphanId);
    localStorage.setItem(
      "gram-bubbles:0.0.100",
      JSON.stringify({
        "0.0.200": [
          {
            id: "orphan-540",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: orphanId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "failed",
            paymentRetryable: false,
            paymentError: "Payment may not have gone through. Check before resending.",
          },
        ],
      }),
    );
    const failure = await alice.retryPayment?.("0.0.200", orphanId).catch((cause: unknown) => cause);
    const { formatPaymentUiError } = await import("../src/lib/payment-errors.js");
    expect(formatPaymentUiError(failure, "retry failed")).toBe(
      "That earlier payment's status is uncertain. Check HashScan before sending again.",
    );
    expect(formatPaymentUiError(failure, "retry failed")).not.toMatch(/NOT sent/);
  }, 20_000);

  it.each([300, 540])("prompts composer and Retry for a retained pending payment at %ss", async (age) => {
    const seconds = Math.floor(Date.now() / 1000) - age;
    const pendingId = `0.0.100@${seconds}.1`;
    const { alice, executes, lookedUp } = await recipient();
    await seedPending(pendingId);
    await alice.resumePendingPayments?.();
    expect(lookedUp.has(pendingId)).toBe(true);
    lookedUp.clear();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(lookedUp.has(pendingId)).toBe(true);
    await expect(alice.sendHbar("0.0.200", 200_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    await expect(alice.retryPayment?.("0.0.200", pendingId)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it.each([300, 540])("confirms a retained pending payment found successful at %ss and does not send", async (age) => {
    const seconds = Math.floor(Date.now() / 1000) - age;
    const pendingId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient({ confirmId: pendingId });
    await seedPending(pendingId);
    const sent = await alice.sendHbar("0.0.200", 200_000_000n);
    expect(executes()).toBe(0);
    expect(sent.status).toBe("confirmed");
    const thread = await alice.loadThread("0.0.200");
    expect(thread.find((bubble) => bubble.transactionId === pendingId)?.paymentStatus).toBe("confirmed");
  }, 20_000);

  it("sends once after an expired payment prompt is accepted, and not when it is cancelled", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const cancelled = await recipient({ walletError: true });
    await seedPending(pendingId);
    await cancelled.alice.resumePendingPayments?.();
    await expect(cancelled.alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(cancelled.executes()).toBe(0);

    localStorage.clear();
    const same = await recipient({ walletError: true });
    await seedPending(pendingId);
    await same.alice.resumePendingPayments?.();
    const samePrompt = await same.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    await same.alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (samePrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(same.executes()).toBe(1);

    localStorage.clear();
    const different = await recipient({ walletError: true });
    await seedPending(pendingId);
    await different.alice.resumePendingPayments?.();
    const differentPrompt = await different.alice.sendHbar("0.0.200", 200_000_000n).catch((cause: unknown) => cause);
    await different.alice
      .sendHbar("0.0.200", 200_000_000n, {
        confirmResend: true,
        confirmToken: (differentPrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(different.executes()).toBe(1);

    localStorage.clear();
    const retried = await recipient({ walletError: true });
    await seedPending(pendingId);
    await retried.alice.resumePendingPayments?.();
    await expect(retried.alice.retryPayment?.("0.0.200", pendingId)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    const retryPrompt = await retried.alice.retryPayment?.("0.0.200", pendingId).catch((cause: unknown) => cause);
    await retried.alice
      .retryPayment?.("0.0.200", pendingId, {
        confirmResend: true,
        confirmToken: (retryPrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(retried.executes()).toBe(1);
  }, 60_000);

  it.each([100_000_000n, 200_000_000n])("re-prompts a second tab that accepts a stale payment token for %s", async (amount) => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { alice, openSecond, executes } = await recipient({ walletError: true });
    const second = await openSecond();
    await seedPending(pendingId);
    await alice.resumePendingPayments?.();
    const prompt = await alice.sendHbar("0.0.200", amount).catch((cause: unknown) => cause);
    const token = (prompt as { paymentConfirmToken?: string }).paymentConfirmToken;
    await alice.sendHbar("0.0.200", amount, { confirmResend: true, confirmToken: token }).catch(() => undefined);
    expect(executes()).toBe(1);
    await expect(second.sendHbar("0.0.200", amount, { confirmResend: true, confirmToken: token })).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(1);
  }, 30_000);

  it("still guards a payment dismissed before it was tracked", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient();
    seedOrphan(orphanId);
    alice.dismissPayment?.("0.0.200", orphanId);
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it("still guards an unverified payment bubble", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient();
    localStorage.setItem(
      "gram-bubbles:0.0.100",
      JSON.stringify({
        "0.0.200": [
          {
            id: "unverified-pay",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: orphanId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "unverified",
          },
        ],
      }),
    );
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it("caps uncertain payments and does not revive an expired bubble", async () => {
    const { rememberUncertainPayment, listUncertainPayments } = await import("../src/lib/payment-pending.js");
    const { PAYMENT_UNCERTAIN_RETENTION_MS } = await import("../src/lib/payment-ids.js");
    for (let index = 0; index < 51; index += 1) {
      rememberUncertainPayment("0.0.100", {
        peer: "0.0.200",
        transactionId: `0.0.100@${1_700_000_000 + index}.1`,
        tinybars: "100000000",
        createdAt: Date.now() - index,
      });
    }
    expect(listUncertainPayments("0.0.100")).toHaveLength(50);
    localStorage.removeItem("gram-uncertain-payments:0.0.100");
    const oldId = `0.0.100@${Math.floor((Date.now() - PAYMENT_UNCERTAIN_RETENTION_MS - 60_000) / 1000)}.1`;
    const { alice, executes } = await recipient({ walletError: true });
    seedOrphan(oldId);
    const expiredPrompt = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    await alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken:
          expiredPrompt instanceof Error
            ? (expiredPrompt as { paymentConfirmToken?: string }).paymentConfirmToken
            : undefined,
      })
      .catch(() => undefined);
    expect(executes()).toBe(1);
    expect(localStorage.getItem("gram-uncertain-payments:0.0.100")).toBeNull();
  }, 20_000);

  it("does not restore payment storage if the account is cleared during lookup", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { clearAccountLocalData } = await import("../src/lib/multi-account.js");
    const { alice } = await recipient({
      confirmId: pendingId,
      onLookup: () => clearAccountLocalData("0.0.100"),
    });
    await seedPending(pendingId);
    await alice.sendHbar("0.0.200", 100_000_000n).catch(() => undefined);
    expect(localStorage.getItem("gram-pending-payments:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-bubbles:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-confirmed-payments:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-uncertain-payments:0.0.100")).toBeNull();
  }, 20_000);

  it("does not restore payment storage when resume finishes after sign-out", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { clearAccountLocalData } = await import("../src/lib/multi-account.js");
    const { alice } = await recipient({
      onLookup: () => clearAccountLocalData("0.0.100"),
    });
    await seedPending(pendingId);
    await alice.resumePendingPayments?.();
    expect(localStorage.getItem("gram-pending-payments:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-bubbles:0.0.100")).toBeNull();
    expect(localStorage.getItem("gram-uncertain-payments:0.0.100")).toBeNull();
  }, 20_000);

  it("clears an uncertain entry when background confirmation resolves it", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { rememberUncertainPayment, listUncertainPayments } = await import("../src/lib/payment-pending.js");
    const { alice, executes } = await recipient({ confirmId: pendingId, walletError: true });
    await seedPending(pendingId);
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: pendingId,
      tinybars: "100000000",
      createdAt: Date.now(),
    });
    await alice.loadThread("0.0.200");
    expect(listUncertainPayments("0.0.100", "0.0.200").filter((row) => !row.resolved)).toHaveLength(0);
    await alice.sendHbar("0.0.200", 200_000_000n).catch(() => undefined);
    expect(executes()).toBe(1);
  }, 20_000);

  it("prompts after an unresolved payment is evicted from the cap", async () => {
    const { rememberUncertainPayment } = await import("../src/lib/payment-pending.js");
    const oldId = `0.0.100@${Math.floor(Date.now() / 1000) - 540}.1`;
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: oldId,
      tinybars: "100000000",
      createdAt: Date.now() - 10_000,
    });
    for (let index = 0; index < 50; index += 1) {
      rememberUncertainPayment("0.0.100", {
        peer: "0.0.300",
        transactionId: `0.0.100@${1_700_100_000 + index}.1`,
        tinybars: "100000000",
        createdAt: Date.now() - index,
      });
    }
    const { alice, executes } = await recipient();
    await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toMatchObject({
      paymentFailure: "payment_resend_confirm",
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it("confirms an uncertain payment when Retry finds a successful mirror record", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    let landed = false;
    const { alice, executes } = await recipient({ confirmIdNow: () => (landed ? pendingId : undefined) });
    await seedPending(pendingId);
    await alice.resumePendingPayments?.();
    const { getPendingPayment } = await import("../src/lib/payment-pending.js");
    expect(getPendingPayment("0.0.100", pendingId)?.status).toBe("uncertain");
    landed = true;
    const retried = await alice.retryPayment?.("0.0.200", pendingId);
    expect(retried?.paymentStatus).toBe("confirmed");
    expect(executes()).toBe(0);
    expect(getPendingPayment("0.0.100", pendingId)?.status).toBe("confirmed");
  }, 20_000);

  it("lets only one successful tab spend a shared payment acceptance", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    let confirmReplacement = false;
    const { alice, openSecond, executes } = await recipient({
      confirmIdNow: () => undefined,
      confirmReplacementOnly: () => confirmReplacement,
      originalId: pendingId,
    });
    const second = await openSecond();
    const third = await openSecond();
    await seedPending(pendingId);
    await alice.resumePendingPayments?.();
    const prompt = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    const token = (prompt as { paymentConfirmToken?: string }).paymentConfirmToken;
    confirmReplacement = true;
    await alice.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: token });
    expect(executes()).toBe(1);
    await expect(
      second.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: token }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    await expect(
      third.sendHbar("0.0.200", 200_000_000n, { confirmResend: true, confirmToken: token }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(executes()).toBe(1);

    localStorage.clear();
    let confirmOrphanReplacement = false;
    const orphan = await recipient({ confirmReplacementOnly: () => confirmOrphanReplacement, originalId: pendingId });
    const orphanSecond = await orphan.openSecond();
    seedOrphan(pendingId);
    const orphanPrompt = await orphan.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    const orphanToken = (orphanPrompt as { paymentConfirmToken?: string }).paymentConfirmToken;
    confirmOrphanReplacement = true;
    await orphan.alice.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: orphanToken });
    await expect(
      orphanSecond.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: orphanToken }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(orphan.executes()).toBe(1);

    localStorage.clear();
    let retryLanded = false;
    const retried = await recipient({ confirmIdNow: () => (retryLanded ? pendingId : undefined) });
    await seedPending(pendingId);
    await retried.alice.resumePendingPayments?.();
    const composerPrompt = await retried.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    retryLanded = true;
    await retried.alice.retryPayment?.("0.0.200", pendingId);
    await expect(
      retried.alice.sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (composerPrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(retried.executes()).toBe(0);

    localStorage.clear();
    const { setPaymentLockWaitMs } = await import("../src/lib/payment-lock.js");
    setPaymentLockWaitMs(40);
    const hanging = await recipient({ hangWallet: true });
    const hangingSecond = await hanging.openSecond();
    const hangingThird = await hanging.openSecond();
    await seedPending(pendingId);
    await hanging.alice.resumePendingPayments?.();
    const hangingPrompt = await hanging.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    const hangingToken = (hangingPrompt as { paymentConfirmToken?: string }).paymentConfirmToken;
    const first = hanging.alice.sendHbar("0.0.200", 100_000_000n, {
      confirmResend: true,
      confirmToken: hangingToken,
    });
    await vi.waitFor(() => expect(hanging.executes()).toBe(1));
    await expect(
      hangingSecond.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: hangingToken }),
    ).rejects.toBeTruthy();
    await expect(
      hangingThird.sendHbar("0.0.200", 200_000_000n, { confirmResend: true, confirmToken: hangingToken }),
    ).rejects.toBeTruthy();
    expect(hanging.executes()).toBe(1);
    setPaymentLockWaitMs(45_000);
    void first;
  }, 40_000);

  it("invalidates an old acceptance when thread loading confirms the original payment", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    let landed = false;
    const loaded = await recipient({ confirmIdNow: () => (landed ? orphanId : undefined) });
    const loadedSecond = await loaded.openSecond();
    seedOrphan(orphanId);
    const loadPrompt = await loaded.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    landed = true;
    await loaded.alice.loadThread("0.0.200");
    await expect(
      loadedSecond.sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (loadPrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(loaded.executes()).toBe(0);

    localStorage.clear();
    const failedId = `0.0.100@${seconds}.2`;
    let failedLanded = false;
    const failed = await recipient({ confirmIdNow: () => (failedLanded ? failedId : undefined) });
    const failedSecond = await failed.openSecond();
    localStorage.setItem(
      "gram-bubbles:0.0.100",
      JSON.stringify({
        "0.0.200": [
          {
            id: "failed-orphan",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: failedId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "failed",
            paymentError: "Payment may not have gone through. Check before resending.",
          },
        ],
      }),
    );
    const { rememberUncertainPayment } = await import("../src/lib/payment-pending.js");
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: failedId,
      tinybars: "100000000",
      createdAt: Date.now(),
    });
    const failedPrompt = await failed.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    failedLanded = true;
    await failed.alice.loadThread("0.0.200");
    await expect(
      failedSecond.sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (failedPrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(failed.executes()).toBe(0);

    localStorage.clear();
    let resumeLanded = false;
    const resumed = await recipient({ confirmIdNow: () => (resumeLanded ? orphanId : undefined) });
    const resumedSecond = await resumed.openSecond();
    await seedPending(orphanId);
    await resumed.alice.resumePendingPayments?.();
    const resumePrompt = await resumed.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    resumeLanded = true;
    await resumed.alice.resumePendingPayments?.();
    await expect(
      resumedSecond.sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (resumePrompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(resumed.executes()).toBe(0);
  }, 40_000);

  it("keeps payment generations separate and rejects a missing or cleared generation", async () => {
    const {
      paymentConfirmGeneration,
      consumePaymentConfirmGeneration,
    } = await import("../src/lib/payment-pending.js");
    const { clearAccountLocalData } = await import("../src/lib/multi-account.js");
    const first = paymentConfirmGeneration("0.0.100", "0.0.200");
    const other = paymentConfirmGeneration("0.0.100", "0.0.300");
    expect(first).not.toBe(other);
    consumePaymentConfirmGeneration("0.0.100", "0.0.200");
    expect(paymentConfirmGeneration("0.0.100", "0.0.300")).toBe(other);
    localStorage.setItem("gram-payment-generation:0.0.100:0.0.200", "not-a-generation");
    const replaced = paymentConfirmGeneration("0.0.100", "0.0.200");
    expect(replaced).not.toBe("not-a-generation");
    expect(replaced).not.toBe(first);

    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient();
    seedOrphan(pendingId);
    const prompt = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    const token = (prompt as { paymentConfirmToken?: string }).paymentConfirmToken;
    clearAccountLocalData("0.0.100");
    seedOrphan(pendingId);
    await expect(
      alice.sendHbar("0.0.200", 100_000_000n, { confirmResend: true, confirmToken: token }),
    ).rejects.toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect(executes()).toBe(0);
  }, 20_000);

  it("does not clear a legacy overflow flag when an unrelated payment confirms", async () => {
    const { peerHasUnresolvedOverflow } = await import("../src/lib/payment-pending.js");
    localStorage.setItem("gram-uncertain-overflow:0.0.100", JSON.stringify([{ peer: "0.0.200", tinybars: "200000000" }]));
    const seconds = Math.floor(Date.now() / 1000) - 30;
    const unrelated = `0.0.100@${seconds}.1`;
    const { alice } = await recipient({ confirmId: unrelated });
    await seedPending(unrelated);
    await alice.resumePendingPayments?.();
    expect(peerHasUnresolvedOverflow("0.0.100", "0.0.200")).toBe(true);
  }, 20_000);

  it("clears an accepted overflow flag when the mirror confirms the replacement", async () => {
    const { rememberUncertainPayment, peerHasUnresolvedOverflow } = await import("../src/lib/payment-pending.js");
    const oldId = `0.0.100@${Math.floor(Date.now() / 1000) - 540}.1`;
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: oldId,
      tinybars: "200000000",
      createdAt: Date.now() - 10_000,
    });
    for (let index = 0; index < 50; index += 1) {
      rememberUncertainPayment("0.0.100", {
        peer: "0.0.300",
        transactionId: `0.0.100@${1_700_400_000 + index}.1`,
        tinybars: "100000000",
        createdAt: Date.now() - index,
      });
    }
    let confirmReplacement = false;
    const pending = await recipient({
      walletError: true,
      confirmReplacementOnly: () => confirmReplacement,
      originalId: oldId,
    });
    const prompt = await pending.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    await pending.alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (prompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(peerHasUnresolvedOverflow("0.0.100", "0.0.200")).toBe(true);
    confirmReplacement = true;
    await pending.alice.loadThread("0.0.200");
    expect(peerHasUnresolvedOverflow("0.0.100", "0.0.200")).toBe(false);
  }, 30_000);

  it("marks a pre-wallet storage failure as not sent", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const pendingId = `0.0.100@${seconds}.1`;
    const { alice, executes } = await recipient();
    seedOrphan(pendingId);
    const prompt = await alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key, value) {
      if (String(key).startsWith("gram-payment-generation:")) throw new Error("quota");
      return original.call(this, key, value);
    };
    try {
      await expect(
        alice.sendHbar("0.0.200", 100_000_000n, {
          confirmResend: true,
          confirmToken: (prompt as { paymentConfirmToken?: string }).paymentConfirmToken,
        }),
      ).rejects.toMatchObject({ paymentOutcome: "unsent" });
    } finally {
      Storage.prototype.setItem = original;
    }
    expect(executes()).toBe(0);
  }, 20_000);

  it("records an incoming confirmed payment without advancing the recipient generation", async () => {
    const { alice, bob } = await recipient({
      confirmSent: true,
      consensusTimestamp: `${Math.floor(Date.now() / 1000) + 120}.000000001`,
    });
    const { hasConfirmedPayment, paymentConfirmGeneration } = await import("../src/lib/payment-pending.js");
    const before = paymentConfirmGeneration("0.0.200", "0.0.100");
    const sent = await alice.sendHbar("0.0.200", 100_000_000n);
    expect(sent.status).toBe("confirmed");
    await bob.pollInbox();
    const thread = await bob.loadThread("0.0.100");
    expect(thread.some((bubble) => bubble.transactionId && bubble.paymentStatus === "confirmed")).toBe(true);
    expect(hasConfirmedPayment("0.0.200", sent.transactionId)).toBe(true);
    expect(paymentConfirmGeneration("0.0.200", "0.0.100")).toBe(before);
  }, 20_000);

  it("keeps a no-longer-retryable replacement failure as not sent", async () => {
    const failedId = "0.0.100@1700000000.1";
    const { persistPendingPayment, updatePendingPayment } = await import("../src/lib/payment-pending.js");
    let armed = false;
    const { alice, executes } = await recipient({
      onAccount: () => {
        if (!armed) return;
        updatePendingPayment("0.0.100", failedId, { status: "confirmed", confirmed: true });
      },
    });
    persistPendingPayment("0.0.100", {
      transactionId: failedId,
      conversation: "0.0.200",
      tinybars: "100000000",
      from: "0.0.100",
      to: "0.0.200",
      network: "mainnet",
      createdAt: new Date().toISOString(),
      bubbleId: "failed-retry",
      posted: true,
      confirmed: false,
      status: "failed",
    });
    const { paymentConfirmGeneration } = await import("../src/lib/payment-pending.js");
    armed = true;
    await expect(
      alice.retryPayment?.("0.0.200", failedId, {
        confirmResend: true,
        confirmToken: paymentConfirmGeneration("0.0.100", "0.0.200"),
      }),
    ).rejects.toMatchObject({
      paymentOutcome: "unsent",
      message: expect.stringMatching(/no longer retryable/),
    });
    expect(executes()).toBe(0);
  }, 20_000);

  it("clears an expired orphan uncertain entry when background confirmation succeeds", async () => {
    const seconds = Math.floor(Date.now() / 1000) - 540;
    const orphanId = `0.0.100@${seconds}.1`;
    const { rememberUncertainPayment, listUncertainPayments } = await import("../src/lib/payment-pending.js");
    const { alice, executes } = await recipient({ confirmId: orphanId, walletError: true });
    seedOrphan(orphanId);
    await alice.loadThread("0.0.200");
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: orphanId,
      tinybars: "100000000",
      createdAt: Date.now(),
    });
    await alice.loadThread("0.0.200");
    expect(listUncertainPayments("0.0.100", "0.0.200").filter((row) => !row.resolved)).toHaveLength(0);
    await alice.sendHbar("0.0.200", 200_000_000n).catch(() => undefined);
    expect(executes()).toBe(1);
  }, 20_000);

  it("keeps the overflow prompt until an accepted send succeeds and shows the real amount", async () => {
    const { rememberUncertainPayment, peerHasUnresolvedOverflow } = await import("../src/lib/payment-pending.js");
    const oldId = `0.0.100@${Math.floor(Date.now() / 1000) - 540}.1`;
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: oldId,
      tinybars: "200000000",
      createdAt: Date.now() - 10_000,
    });
    for (let index = 0; index < 50; index += 1) {
      rememberUncertainPayment("0.0.100", {
        peer: "0.0.300",
        transactionId: `0.0.100@${1_700_200_000 + index}.1`,
        tinybars: "100000000",
        createdAt: Date.now() - index,
      });
    }
    const failed = await recipient({ walletError: true });
    const prompt = await failed.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    expect(prompt).toMatchObject({ paymentFailure: "payment_resend_confirm" });
    expect((prompt as Error).message).toMatch(/2 HBAR/);
    await failed.alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (prompt as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(failed.executes()).toBe(1);
    expect(peerHasUnresolvedOverflow("0.0.100", "0.0.200")).toBe(true);

    localStorage.clear();
    rememberUncertainPayment("0.0.100", {
      peer: "0.0.200",
      transactionId: oldId,
      tinybars: "200000000",
      createdAt: Date.now() - 10_000,
    });
    for (let index = 0; index < 50; index += 1) {
      rememberUncertainPayment("0.0.100", {
        peer: "0.0.300",
        transactionId: `0.0.100@${1_700_300_000 + index}.1`,
        tinybars: "100000000",
        createdAt: Date.now() - index,
      });
    }
    const sent = await recipient();
    const again = await sent.alice.sendHbar("0.0.200", 100_000_000n).catch((cause: unknown) => cause);
    await sent.alice
      .sendHbar("0.0.200", 100_000_000n, {
        confirmResend: true,
        confirmToken: (again as { paymentConfirmToken?: string }).paymentConfirmToken,
      })
      .catch(() => undefined);
    expect(sent.executes()).toBe(1);
    expect(peerHasUnresolvedOverflow("0.0.100", "0.0.200")).toBe(false);
  }, 60_000);

  it("keeps 12 old failed bubbles under the failed-recheck cap", async () => {
    const { bob, lookedUp } = await recipient();
    const failed = Array.from({ length: 12 }, (_, index) => ({
      id: `failed-${index}`,
      from: "0.0.100",
      amount: "1",
      tinybars: "100000000",
      transactionId: `0.0.100@${Math.floor(Date.now() / 1000) - index}.1`,
      paymentFrom: "0.0.100",
      paymentTo: "0.0.200",
      paymentStatus: "failed" as const,
      paymentError: "This payment expired before the mirror node recorded it.",
    }));
    localStorage.setItem("gram-bubbles:0.0.200", JSON.stringify({ "0.0.100": failed }));
    await bob.loadThread("0.0.100");
    expect(lookedUp.size).toBeLessThanOrEqual(4);
  }, 20_000);

  it("eventually checks an older payment behind eight newer pending ones", async () => {
    const older = `0.0.100@${Math.floor(Date.now() / 1000) - 30}.1`;
    const { bob } = await recipient({ confirmId: older });
    const newer = Array.from({ length: 8 }, (_, index) => ({
      id: `pending-${index}`,
      from: "0.0.100",
      amount: "1",
      tinybars: "100000000",
      transactionId: `0.0.100@${Math.floor(Date.now() / 1000) - index}.2`,
      paymentFrom: "0.0.100",
      paymentTo: "0.0.200",
      paymentStatus: "pending" as const,
    }));
    localStorage.setItem(
      "gram-bubbles:0.0.200",
      JSON.stringify({
        "0.0.100": [
          ...newer,
          {
            id: "older",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: older,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "pending",
          },
        ],
      }),
    );
    await bob.loadThread("0.0.100");
    const second = await bob.loadThread("0.0.100");
    expect(second.find((bubble) => bubble.id === "older")?.paymentStatus).toBe("confirmed");
  }, 20_000);

  it("does not label Sender cancelled unless the payment sender posted the update", async () => {
    const { alice, bob } = await recipient({ rejectCode: 5000 });
    await alice.sendHbar("0.0.200", 100_000_000n).catch(() => undefined);
    await bob.pollInbox();
    const thread = await bob.loadThread("0.0.100");
    const payment = thread.find((bubble) => bubble.amount);
    expect(payment?.paymentAdvisory).toBe("Sender cancelled");
    expect(payment?.paymentStatus).not.toBe("confirmed");
  }, 20_000);

  it("does not confirm a failed bubble whose transaction was confirmed in another thread", async () => {
    const crossId = `0.0.100@${Math.floor(Date.now() / 1000)}.9`;
    const { bob } = await recipient({ confirmId: crossId });
    const { markPaymentConfirmed } = await import("../src/lib/payment-pending.js");
    markPaymentConfirmed("0.0.200", crossId, "0.0.300");
    localStorage.setItem(
      "gram-bubbles:0.0.200",
      JSON.stringify({
        "0.0.100": [
          {
            id: "failed-cross",
            from: "0.0.100",
            amount: "1",
            tinybars: "100000000",
            transactionId: crossId,
            paymentFrom: "0.0.100",
            paymentTo: "0.0.200",
            paymentStatus: "failed",
            paymentError: "This payment expired before the mirror node recorded it.",
          },
        ],
      }),
    );
    const thread = await bob.loadThread("0.0.100");
    expect(thread.find((bubble) => bubble.id === "failed-cross")?.paymentStatus).toBe("unverified");
  }, 20_000);

  it("stops waiting for the payment lock and reports still confirming", async () => {
    const { setPaymentLockWaitMs, PAYMENT_LOCK_WAIT_MS } = await import("../src/lib/payment-lock.js");
    setPaymentLockWaitMs(40);
    try {
      const { alice } = await recipient({ hangWallet: true });
      const first = alice.sendHbar("0.0.200", 100_000_000n);
      await new Promise((resolve) => setTimeout(resolve, 30));
      await expect(alice.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/still confirming/);
      void first;
    } finally {
      setPaymentLockWaitMs(PAYMENT_LOCK_WAIT_MS);
    }
  }, 20_000);
});

async function seedPending(transactionId: string) {
  const { persistPendingPayment } = await import("../src/lib/payment-pending.js");
  persistPendingPayment("0.0.100", {
    transactionId,
    conversation: "0.0.200",
    tinybars: "100000000",
    from: "0.0.100",
    to: "0.0.200",
    network: "mainnet",
    createdAt: new Date().toISOString(),
    bubbleId: "pending-retained",
    posted: true,
    confirmed: false,
    status: "confirming",
  });
  localStorage.setItem(
    "gram-bubbles:0.0.100",
    JSON.stringify({
      "0.0.200": [
        {
          id: "pending-retained",
          from: "0.0.100",
          amount: "1",
          tinybars: "100000000",
          transactionId,
          paymentFrom: "0.0.100",
          paymentTo: "0.0.200",
          paymentStatus: "confirming",
        },
      ],
    }),
  );
}

function seedOrphan(transactionId: string) {
  localStorage.setItem(
    "gram-bubbles:0.0.100",
    JSON.stringify({
      "0.0.200": [
        {
          id: "orphan-540",
          from: "0.0.100",
          amount: "1",
          tinybars: "100000000",
          transactionId,
          paymentFrom: "0.0.100",
          paymentTo: "0.0.200",
          paymentStatus: "confirming",
        },
      ],
    }),
  );
}

async function recipient(options?: {
  confirmId?: string;
  confirmIdNow?: () => string | undefined;
  rejectWallet?: boolean;
  hangWallet?: boolean;
  walletError?: boolean;
  mirrorError?: boolean;
  rejectCode?: number;
  onLookup?: () => void;
  confirmSent?: boolean;
  confirmSentNow?: () => boolean;
  confirmReplacementOnly?: () => boolean;
  originalId?: string;
  onAccount?: () => void;
  consensusTimestamp?: string;
}) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const keys = {
    "0.0.100": aliceKey.publicKey.toStringRaw(),
    "0.0.200": bobKey.publicKey.toStringRaw(),
  };
  const lookedUp = new Set<string>();
  let executes = 0;
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      options?.onAccount?.();
      const keyHex = keys[accountId as keyof typeof keys];
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction(transactionId) {
      lookedUp.add(transactionId);
      options?.onLookup?.();
      if (options?.mirrorError) throw new Error("mirror unavailable");
      const confirmId = options?.confirmIdNow?.() ?? options?.confirmId;
      const confirmSent = options?.confirmSentNow?.() ?? options?.confirmSent;
      const replacementOnly = options?.confirmReplacementOnly?.() ?? false;
      if (!confirmSent && !replacementOnly && !confirmId) return null;
      if (replacementOnly && options?.originalId && transactionId.replace("@", "-") === options.originalId.replace("@", "-")) {
        return null;
      }
      const wanted = (confirmSent || replacementOnly ? transactionId : confirmId!).replace("@", "-").replace(/\.(\d+)$/, "-$1");
      const got = transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
      if (!confirmSent && !replacementOnly && got !== wanted) return null;
      return {
        transactionId: wanted,
        entityId: null,
        consensusTimestamp: options?.consensusTimestamp ?? "1700000201.000000001",
        result: "SUCCESS",
        transfers: [
          { account: "0.0.100", tinybars: -100_000_000n },
          { account: "0.0.200", tinybars: 100_000_000n },
        ],
      };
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
        if (options?.rejectCode) throw Object.assign(new Error("User rejected"), { code: options.rejectCode });
        if (options?.rejectWallet) throw new Error("User rejected");
        if (options?.hangWallet) return new Promise(() => undefined);
        if (options?.walletError) throw new Error("Wallet not responding, reopen HashPack");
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
  const openSecond = async () => {
    const second = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await second.ensureReady(session("0.0.100", aliceKey), { explicitDeviceLink: true });
    await second.openPeer("0.0.200");
    return second;
  };
  return { alice, openSecond, bob, lookedUp, executes: () => executes };
}
