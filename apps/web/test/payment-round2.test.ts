import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { WalletNotRespondingError } from "../src/adapters/wallet-connect.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient, MirrorTransaction } from "../src/lib/mirror.js";
import { persistPendingPayment } from "../src/lib/payment-pending.js";
import { sameThreadKeepsConfirmed } from "../src/lib/payment-ids.js";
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

async function walletSession(execute: (bytes: Uint8Array) => Promise<{ transactionId: string }>) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  const peer = PrivateKey.generateED25519();
  return {
    keyHex: wallet.publicKey.toStringRaw(),
    peerKeyHex: peer.publicKey.toStringRaw(),
    peer,
    session: createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
      },
      executeTransaction: execute,
    }),
  };
}

function mirrorWith(options: {
  keyHex: string;
  peerKeyHex?: string;
  receipt?: () => MirrorTransaction | null;
  recent?: () => Promise<MirrorTransaction[]>;
  transactionError?: boolean;
}): MirrorClient {
  return {
    async getAccount(accountId) {
      return {
        accountId,
        tinybars: 500_000_000n,
        hbar: "5",
        keyType: "ED25519",
        keyHex: accountId === "0.0.100" ? options.keyHex : (options.peerKeyHex ?? options.keyHex),
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      if (options.transactionError) throw new Error("Mirror node request timed out");
      return options.receipt?.() ?? null;
    },
    async listRecentCryptoTransfers() {
      return options.recent ? options.recent() : [];
    },
  };
}

describe("payment round 2 safety", () => {
  it("lets only one of two concurrent services prompt the wallet", async () => {
    let executes = 0;
    const execute = async () => {
      executes += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw new WalletNotRespondingError();
    };
    const wallet = await walletSession(execute);
    const mirror = mirrorWith({ keyHex: wallet.keyHex, peerKeyHex: wallet.peerKeyHex });
    const fake = createFakeV1();
    const first = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    const second = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await first.ensureReady(wallet.session, { explicitDeviceLink: true });
    await second.ensureReady(wallet.session, { explicitDeviceLink: true });
    const peerChat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(
      createMemorySession({
        accountId: "0.0.200",
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(wallet.peer.sign(prefix)) };
        },
        executeTransaction: async () => ({ transactionId: "0.0.200@1.1" }),
      }),
      { explicitDeviceLink: true },
    );
    await first.openPeer("0.0.200");
    await second.openPeer("0.0.200");
    await Promise.allSettled([first.sendHbar("0.0.200", 100_000_000n), second.sendHbar("0.0.200", 100_000_000n)]);
    expect(executes).toBe(1);
  }, 20_000);

  it("does not send again after pending storage is removed while confirming", async () => {
    let executes = 0;
    const wallet = await walletSession(async () => {
      executes += 1;
      throw new WalletNotRespondingError();
    });
    const recent: MirrorTransaction = {
      transactionId: "0.0.100-1700000000-1",
      entityId: null,
      consensusTimestamp: "1700000001.000000001",
      result: "SUCCESS",
      transfers: [
        { account: "0.0.100", tinybars: -100_000_000n },
        { account: "0.0.200", tinybars: 100_000_000n },
      ],
    };
    const mirror = mirrorWith({
      keyHex: wallet.keyHex,
      peerKeyHex: wallet.peerKeyHex,
      recent: async () => (executes > 0 ? [recent] : []),
    });
    const fake = createFakeV1();
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(wallet.session, { explicitDeviceLink: true });
    const peerChat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(
      createMemorySession({
        accountId: "0.0.200",
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(wallet.peer.sign(prefix)) };
        },
        executeTransaction: async () => ({ transactionId: "0.0.200@1.1" }),
      }),
      { explicitDeviceLink: true },
    );
    await chat.openPeer("0.0.200");
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    localStorage.removeItem("gram-pending-payments:0.0.100");
    localStorage.removeItem("gram-bubbles:0.0.100");
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/already sent/);
    expect(executes).toBe(1);
  }, 20_000);

  it("blocks Retry on a failed row while the mirror is erroring", async () => {
    let executes = 0;
    const wallet = await walletSession(async () => {
      executes += 1;
      return { transactionId: "0.0.100@1.1" };
    });
    const mirror = mirrorWith({ keyHex: wallet.keyHex, peerKeyHex: wallet.peerKeyHex, transactionError: true });
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(createFakeV1()));
    await chat.ensureReady(wallet.session, { explicitDeviceLink: true });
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
    await expect(chat.retryPayment?.("0.0.200", "0.0.100@1700000000.1")).rejects.toThrow(/could not be checked/);
    expect(executes).toBe(0);
  });

  it("keeps a confirmed payment confirmed when the same thread records the redemption again", () => {
    expect(sameThreadKeepsConfirmed("0.0.200", "0.0.200")).toBe(true);
    expect(sameThreadKeepsConfirmed("0.0.300", "0.0.200")).toBe(false);
    expect(sameThreadKeepsConfirmed(null, "0.0.200")).toBe(true);
  });
});
