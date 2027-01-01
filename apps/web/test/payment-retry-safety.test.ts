import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { WalletNotRespondingError } from "../src/adapters/wallet-connect.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient, MirrorTransaction } from "../src/lib/mirror.js";
import { getPendingPayment, listOpenPendingPayments } from "../src/lib/payment-pending.js";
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

function successReceipt(transactionId: string): MirrorTransaction {
  const mirrorId = transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
  return {
    transactionId: mirrorId,
    entityId: null,
    consensusTimestamp: `${Math.floor(Date.now() / 1000) + 5}.000000001`,
    result: "SUCCESS",
    transfers: [
      { account: "0.0.100", tinybars: -100_000_000n },
      { account: "0.0.200", tinybars: 100_000_000n },
    ],
  };
}

async function readyChat(options: {
  execute: (bytes: Uint8Array) => Promise<{ transactionId: string }>;
  receipt: () => MirrorTransaction | null;
}) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  const peerWallet = PrivateKey.generateED25519();
  const keyHex = wallet.publicKey.toStringRaw();
  const peerKeyHex = peerWallet.publicKey.toStringRaw();
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      return {
        accountId,
        tinybars: 500_000_000n,
        hbar: "5",
        keyType: "ED25519",
        keyHex: accountId === "0.0.100" ? keyHex : peerKeyHex,
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return options.receipt();
    },
    async listRecentCryptoTransfers() {
      return [];
    },
  };
  const session = createMemorySession({
    accountId: "0.0.100",
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
    executeTransaction: options.execute,
  });
  const fake = createFakeV1();
  const chat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
  const peerChat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
  await chat.ensureReady(session, { explicitDeviceLink: true });
  await peerChat.ensureReady(
    createMemorySession({
      accountId: "0.0.200",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(peerWallet.sign(prefix)) };
      },
      executeTransaction: async () => ({ transactionId: "0.0.200@1.1" }),
    }),
    { explicitDeviceLink: true },
  );
  await chat.openPeer("0.0.200");
  return chat;
}

describe("payment retry safety", () => {
  it("does not create a second transfer when Retry follows wallet not responding", async () => {
    let frozenId = "";
    let executes = 0;
    const chat = await readyChat({
      execute: async (bytes) => {
        executes += 1;
        const { Transaction } = await import("@hiero-ledger/sdk");
        frozenId = Transaction.fromBytes(new Uint8Array(bytes)).transactionId?.toString() ?? "";
        throw new WalletNotRespondingError();
      },
      receipt: () => null,
    });
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    expect(executes).toBe(1);
    const pending = getPendingPayment("0.0.100", frozenId);
    expect(pending?.status).toBe("confirming");
    await chat.retryPayment?.("0.0.200", frozenId);
    await chat.sendHbar("0.0.200", 100_000_000n);
    expect(executes).toBe(1);
    expect(getPendingPayment("0.0.100", frozenId)?.transactionId).toBe(frozenId);
  }, 20_000);

  it("does not make a dismissed payment retryable as a new transfer", async () => {
    let frozenId = "";
    let executes = 0;
    const chat = await readyChat({
      execute: async (bytes) => {
        executes += 1;
        const { Transaction } = await import("@hiero-ledger/sdk");
        frozenId = Transaction.fromBytes(new Uint8Array(bytes)).transactionId?.toString() ?? "";
        throw new WalletNotRespondingError();
      },
      receipt: () => null,
    });
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    chat.dismissPayment?.("0.0.200", frozenId);
    expect(getPendingPayment("0.0.100", frozenId)?.status).toBe("confirming");
    await chat.retryPayment?.("0.0.200", frozenId);
    expect(executes).toBe(1);
    expect(listOpenPendingPayments("0.0.100")).toHaveLength(1);
  }, 20_000);

  it("confirms a late landing after the wallet response was lost", async () => {
    let frozenId = "";
    let landed = false;
    const chat = await readyChat({
      execute: async (bytes) => {
        const { Transaction } = await import("@hiero-ledger/sdk");
        frozenId = Transaction.fromBytes(new Uint8Array(bytes)).transactionId?.toString() ?? "";
        throw new WalletNotRespondingError();
      },
      receipt: () => (landed && frozenId ? successReceipt(frozenId) : null),
    });
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Wallet not responding/);
    expect(getPendingPayment("0.0.100", frozenId)?.status).toBe("confirming");
    landed = true;
    await chat.resumePendingPayments?.();
    expect(getPendingPayment("0.0.100", frozenId)?.status).toBe("confirmed");
  }, 20_000);
});
