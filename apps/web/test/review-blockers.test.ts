import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { getServer, redeemInviteRecord, setActiveServerAccount } from "../src/lib/servers.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import type { HederaWalletSession } from "../src/adapters/hedera-session.js";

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

async function walletFor(
  accountId: string,
  ledger: ReturnType<typeof createFakeLedger>,
  wallet?: { sign(bytes: Uint8Array): Uint8Array; publicKey: { toStringRaw(): string } },
): Promise<HederaWalletSession> {
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const key = wallet ?? PrivateKey.generateED25519();
  accountKeys.set(accountId, key.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
    },
    executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
  });
}

describe("PR7 review blockers", () => {
  it("reloads after self-revoke and can still MLS with a previously bound peer", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletFor("0.0.100", ledger);
    const bob = await walletFor("0.0.200", ledger);
    const aliceStores = sharedStores();
    const bobStores = sharedStores();
    const aliceChat = createChatService(ledger.mirror, "0.0.77", aliceStores, undefined, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", bobStores, undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    const current = aliceChat.currentDeviceId();
    expect(current).toMatch(/^[0-9a-f]{16}$/);
    await aliceChat.revokeDevice(current!);

    const reloaded = createChatService(ledger.mirror, "0.0.77", aliceStores, undefined, apiChatOptions(fake));
    await reloaded.ensureReady(alice);
    expect(reloaded.currentDeviceId()).not.toBe(current);
    const group = await reloaded.createGroup("After revoke", ["0.0.200"]);
    expect(group.members).toEqual(["0.0.100", "0.0.200"]);
    const opened = await reloaded.openPeer("0.0.200");
    expect(opened.topicId).toBeTruthy();
  });

  it("keeps both devices revoked after sequential KEY_REVOKE publishes", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const ledger = createFakeLedger();
    const wallet = PrivateKey.generateED25519();
    const first = await walletFor("0.0.100", ledger, wallet);
    const second = await walletFor("0.0.100", ledger, wallet);
    const firstChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const secondChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await firstChat.ensureReady(first);
    await secondChat.ensureReady(second);
    const devices = await firstChat.listDevices();
    expect(devices).toHaveLength(2);
    await firstChat.revokeDevice(devices[0]!.deviceId);
    await firstChat.revokeDevice(devices[1]!.deviceId);
    expect(await firstChat.listDevices()).toHaveLength(0);
    await expect(firstChat.revokeDevice(devices[0]!.deviceId)).rejects.toThrow(/not an active bound device/);
    await expect(firstChat.revokeDevice(devices[1]!.deviceId)).rejects.toThrow(/not an active bound device/);
  });

  it("leaves an unbound pending account in pending when approvePending cannot add MLS members", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletFor("0.0.100", ledger);
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    const server = await aliceChat.createServer("Hangout");
    const invite = await aliceChat.createInvite(server.id);
    redeemInviteRecord(invite.invite.code, "0.0.400");
    await expect(aliceChat.approvePending(server.id, "0.0.400")).rejects.toThrow(/binding|KeyPackage/);
    const latest = getServer(server.id);
    expect(latest?.pending).toContain("0.0.400");
    expect(latest?.members).not.toContain("0.0.400");
  });

  it("rejects sendText after the current device is revoked in the same session", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletFor("0.0.100", ledger);
    const bob = await walletFor("0.0.200", ledger);
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    const opened = await aliceChat.openPeer("0.0.200");
    expect(opened.topicId).toBeTruthy();
    await bobChat.pollInbox();
    const current = aliceChat.currentDeviceId();
    await aliceChat.revokeDevice(current!);
    await expect(aliceChat.sendText("0.0.200", "should fail")).rejects.toThrow(/revoked.*reload/i);
    await expect(aliceChat.announcePayment("0.0.200", "0.0.100@1.0", 1n)).rejects.toThrow(
      /revoked.*reload/i,
    );
  });

  it("rejects DM and group sendAttachment after self-revocation without uploading", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const { createMemoryBlobStore } = await import("../src/adapters/blob-store.js");
    const ledger = createFakeLedger();
    const alice = await walletFor("0.0.100", ledger);
    const bob = await walletFor("0.0.200", ledger);
    const carol = await walletFor("0.0.300", ledger);
    const blobs = createMemoryBlobStore();
    const upload = vi.spyOn(blobs, "uploadAttachment");
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const carolChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    await carolChat.ensureReady(carol);
    expect((await aliceChat.openPeer("0.0.200")).topicId).toBeTruthy();
    const group = await aliceChat.createGroup("Crew", ["0.0.200", "0.0.300"]);
    const current = aliceChat.currentDeviceId();
    await aliceChat.revokeDevice(current!);
    const file = new File([new TextEncoder().encode("secret")], "note.txt", { type: "text/plain" });
    await expect(aliceChat.sendAttachment({ kind: "dm", peer: "0.0.200" }, file)).rejects.toThrow(
      /revoked.*reload/i,
    );
    await expect(aliceChat.sendAttachment({ kind: "group", groupId: group.id }, file)).rejects.toThrow(
      /revoked.*reload/i,
    );
    expect(upload).not.toHaveBeenCalled();
  });

  it("does not promote a pending account when a channel group record is missing", async () => {
    const fake = createFakeV1();
    await import("../src/polyfills.js");
    const ledger = createFakeLedger();
    const alice = await walletFor("0.0.100", ledger);
    const bob = await walletFor("0.0.200", ledger);
    const aliceStores = sharedStores();
    const aliceChat = createChatService(ledger.mirror, "0.0.77", aliceStores, undefined, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    const server = await aliceChat.createServer("Hangout");
    const invite = await aliceChat.createInvite(server.id);
    // Local invite records are namespaced per account: redeem against the invite
    // owner's namespace (bob's session is the active one after bob logs in).
    setActiveServerAccount("0.0.100");
    redeemInviteRecord(invite.invite.code, "0.0.200");
    localStorage.setItem("gram-groups", "[]");
    localStorage.setItem("gram-groups:0.0.100", "[]");
    const reloaded = createChatService(ledger.mirror, "0.0.77", aliceStores, undefined, apiChatOptions(fake));
    await reloaded.ensureReady(alice);
    await expect(reloaded.approvePending(server.id, "0.0.200")).rejects.toThrow(/missing its MLS group/);
    const latest = getServer(server.id);
    expect(latest?.pending).toContain("0.0.200");
    expect(latest?.members).not.toContain("0.0.200");
  });
});
