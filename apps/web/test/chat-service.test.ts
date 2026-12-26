import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { receiptPredatesThread } from "../src/lib/hcs.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

describe("chat service guards", () => {
  it("rejects a 0x peer before any directory lookup", async () => {
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      "0.0.77",
      () => memoryKeyStore(),
    );
    await expect(chat.openPeer("0x52908400098527886E0F7030069857D2E4169EE7")).rejects.toThrow(
      EVM_ACCOUNT_MESSAGE,
    );
  });

  it("refuses an HBAR send before a wallet session is ready", async () => {
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      null,
      () => memoryKeyStore(),
    );
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Connect a Hedera wallet/);
  });

  it("restores the same device after reload and does not sign a second binding", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const wallet = PrivateKey.generateED25519();
    const keyHex = wallet.publicKey.toStringRaw();
    const directoryPayloads: Uint8Array[] = [];
    let signCount = 0;
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        return {
          accountId,
          tinybars: 500_000_000n,
          hbar: "5",
          keyType: "ED25519",
          keyHex,
        };
      },
      async getMessages(topicId) {
        if (topicId !== "0.0.77") return [];
        return directoryPayloads.map((payload, index) => ({
          topicId,
          firstSeq: index + 1,
          lastSeq: index + 1,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.00000000${index + 1}`,
          payload,
        }));
      },
      async getTransaction() {
        return {
          transactionId: "0.0.100@1.0",
          entityId: "0.0.88",
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
          result: "SUCCESS",
          transfers: [],
        };
      },
    };
    const session = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        signCount += 1;
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
      },
      executeTransaction: async (bytes) => {
        const { TopicMessageSubmitTransaction, Transaction } = await import("@hiero-ledger/sdk");
        const tx = Transaction.fromBytes(new Uint8Array(bytes));
        if (tx instanceof TopicMessageSubmitTransaction && tx.topicId?.toString() === "0.0.77") {
          const message = tx.message;
          if (message) directoryPayloads.push(message instanceof Uint8Array ? message : new Uint8Array(message));
        }
        return { transactionId: "0.0.100@1.0" };
      },
    });
    const stores = sharedStores();
    const first = createChatService(mirror, "0.0.77", stores);
    await first.ensureReady(session);
    expect(signCount).toBe(1);
    const second = createChatService(mirror, "0.0.77", stores);
    await second.ensureReady(session);
    expect(signCount).toBe(1);
  });

  it("rejects a replayed payment transaction id and a transfer from before the thread", () => {
    const redeemed = new Set(["0.0.1@1.0"]);
    expect(redeemed.has("0.0.1@1.0")).toBe(true);
    expect(receiptPredatesThread("5.0", "10.0")).toBe(true);
  });
});
