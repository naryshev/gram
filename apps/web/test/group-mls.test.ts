import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createMemoryBlobStore } from "../src/adapters/blob-store.js";
import { createChatService } from "../src/lib/chat-service.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import type { MirrorClient } from "../src/lib/mirror.js";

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

const accountKeys = new Map<string, string>();

function createFakeLedger() {
  const topics = new Map<string, Array<{ payload: Uint8Array; consensusTimestamp: string }>>();
  const entities = new Map<string, string>();
  let nextTopic = 8000;
  let nextTx = 1;
  let clock = 0;
  const ledger = {
    mirror: null as unknown as MirrorClient,
    async execute(accountId: string, bytes: Uint8Array) {
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } = await import(
        "@hiero-ledger/sdk"
      );
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const transactionId = `${accountId}@${1_700_000_000 + nextTx}.00000000${nextTx}`;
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
        clock += 1;
        list.push({
          payload,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(clock).padStart(9, "0")}`,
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

async function walletSession(accountId: string, ledger: ReturnType<typeof createFakeLedger>) {
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
    executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
  });
}

describe("MLS groups and encrypted attachments", () => {
  it("creates a group, delivers an MLS message, and round-trips an encrypted attachment", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const carol = await walletSession("0.0.300", ledger);
    const blobs = createMemoryBlobStore();
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const carolChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    await carolChat.ensureReady(carol);
    const group = await aliceChat.createGroup("Crew", ["0.0.200", "0.0.300"]);
    expect(group.members).toEqual(["0.0.100", "0.0.200", "0.0.300"]);
    await bobChat.pollInbox();
    await carolChat.pollInbox();
    const bobGroup = bobChat.listGroups()[0];
    expect(bobGroup).toBeTruthy();
    await aliceChat.sendGroupText(group.id, "hello group");
    const bobBubbles = await bobChat.loadGroupThread(bobGroup!.id);
    expect(bobBubbles.some((bubble) => bubble.text === "hello group")).toBe(true);

    const file = new File([new TextEncoder().encode("secret-bytes")], "note.txt", { type: "text/plain" });
    const sent = await aliceChat.sendAttachment({ kind: "group", groupId: group.id }, file);
    expect(sent.attachment?.blob).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const afterAttach = await bobChat.loadGroupThread(bobGroup!.id);
    const attach = afterAttach.find((bubble) => bubble.attachment)?.attachment;
    expect(attach?.name).toBe("note.txt");
    const downloaded = await bobChat.downloadAttachment(attach!);
    expect(new TextDecoder().decode(downloaded)).toBe("secret-bytes");
  });
});
