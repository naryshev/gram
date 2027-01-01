import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { listOpenPendingPayments } from "../src/lib/payment-pending.js";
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

describe("payment send confirmation", () => {
  it("does not hang when the wallet response is lost, and confirms from the frozen tx id", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const wallet = PrivateKey.generateED25519();
    const peerWallet = PrivateKey.generateED25519();
    const keyHex = wallet.publicKey.toStringRaw();
    const peerKeyHex = peerWallet.publicKey.toStringRaw();
    let frozenId = "";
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
      async listRecentCryptoTransfers() {
        return [];
      },
      async getTransaction(transactionId) {
        if (!frozenId) return null;
        const normalized = transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
        const expected = frozenId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
        if (normalized !== expected) return null;
        return {
          transactionId: expected,
          entityId: null,
          consensusTimestamp: `${Math.floor(Date.now() / 1000) + 5}.000000001`,
          result: "SUCCESS",
          transfers: [
            { account: "0.0.100", tinybars: -100_000_000n },
            { account: "0.0.200", tinybars: 100_000_000n },
          ],
        };
      },
    };
    const session = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
      },
      executeTransaction: async (bytes) => {
        const { Transaction } = await import("@hiero-ledger/sdk");
        frozenId = Transaction.fromBytes(new Uint8Array(bytes)).transactionId?.toString() ?? "";
        return new Promise(() => undefined);
      },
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
    const sent = await chat.sendHbar("0.0.200", 100_000_000n);
    expect(sent.transactionId).toBe(frozenId);
    expect(sent.status).toBe("confirmed");
    expect(listOpenPendingPayments("0.0.100")).toHaveLength(0);
  }, 20_000);
});
