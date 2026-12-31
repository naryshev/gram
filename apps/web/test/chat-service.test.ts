import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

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
    const fake = createFakeV1();
    const first = createChatService(mirror, "0.0.77", stores, undefined, apiChatOptions(fake));
    await first.ensureReady(session);
    expect(signCount).toBe(1);
    const second = createChatService(mirror, "0.0.77", stores, undefined, apiChatOptions(fake));
    await second.ensureReady(session);
    expect(signCount).toBe(1);
  });

  it("renders one payment bubble when the same transfer is cited under two spellings", async () => {
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const fake = createFakeV1();
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice.session);
    await bobChat.ensureReady(bob.session);
    const opened = await aliceChat.openPeer("0.0.200");
    expect(opened.topicId).toBeTruthy();
    await bobChat.pollInbox();
    const receiptTime = `${Math.floor(Date.now() / 1000) + 30}.000000001`;
    ledger.receipt = {
      transactionId: "0.0.100-1700000000-123456789",
      entityId: null,
      consensusTimestamp: receiptTime,
      result: "SUCCESS",
      transfers: [
        { account: "0.0.100", tinybars: -100_000_000n },
        { account: "0.0.200", tinybars: 100_000_000n },
      ],
    };
    await aliceChat.announcePayment("0.0.200", "0.0.100@1700000000.123456789", 100_000_000n);
    await aliceChat.announcePayment("0.0.200", "0.0.100-1700000000-123456789", 100_000_000n);
    const bubbles = await bobChat.loadThread("0.0.100");
    expect(bubbles.filter((bubble) => bubble.amount)).toHaveLength(1);
  });
});

function createFakeLedger() {
  const topics = new Map<string, Array<{ payload: Uint8Array; consensusTimestamp: string }>>();
  const entities = new Map<string, string>();
  let nextTopic = 8000;
  let nextTx = 1;
  const ledger = {
    receipt: null as null | {
      transactionId: string;
      entityId: string | null;
      consensusTimestamp: string | null;
      result: string | null;
      transfers: Array<{ account: string; tinybars: bigint }>;
    },
    mirror: null as unknown as MirrorClient,
    async execute(accountId: string, bytes: Uint8Array) {
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } = await import(
        "@hiero-ledger/sdk"
      );
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const frozenId = tx.transactionId?.toString();
      const transactionId = frozenId || `${accountId}@${1_700_000_000 + nextTx}.00000000${nextTx}`;
      nextTx += 1;
      if (tx instanceof TopicCreateTransaction) {
        const topicId = `0.0.${nextTopic++}`;
        topics.set(topicId, []);
        entities.set(transactionId, topicId);
      } else if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload = message instanceof Uint8Array ? message : new Uint8Array(message ?? []);
        const list = topics.get(topicId) ?? [];
        list.push({
          payload,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(list.length + 1).padStart(9, "0")}`,
        });
        topics.set(topicId, list);
      }
      return { transactionId };
    },
  };
  ledger.mirror = {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages(topicId, options = {}) {
      const rows = topics.get(topicId) ?? [];
      const after = options.afterSequence ?? 0;
      return rows.flatMap((row, index) => {
        const sequence = index + 1;
        if (sequence <= after) return [];
        return [
          {
            topicId,
            firstSeq: sequence,
            lastSeq: sequence,
            consensusTimestamp: row.consensusTimestamp,
            payload: row.payload,
          },
        ];
      });
    },
    async getTransaction(transactionId) {
      const normalized = transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
      if (ledger.receipt && normalized === ledger.receipt.transactionId) return ledger.receipt;
      const entityId = entities.get(transactionId) ?? null;
      if (!entityId) return null;
      return {
        transactionId,
        entityId,
        consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
        result: "SUCCESS",
        transfers: [],
      };
    },
  };
  return ledger;
}

const accountKeys = new Map<string, string>();

async function walletSession(
  accountId: string,
  ledger: ReturnType<typeof createFakeLedger>,
) {
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return {
    session: createMemorySession({
      accountId,
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
      },
      executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
    }),
  };
}
