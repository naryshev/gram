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

async function wallet(accountId: string, executeTransaction: (bytes: Uint8Array) => Promise<{ transactionId: string }>) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const key = PrivateKey.generateED25519();
  const session = createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
    },
    executeTransaction,
  });
  const mirror: MirrorClient = {
    async getAccount(id) {
      return {
        accountId: id,
        tinybars: 500_000_000n,
        hbar: "5",
        keyType: "ED25519",
        keyHex: key.publicKey.toStringRaw(),
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  return { session, mirror };
}

describe("zero-fee sign-in", () => {
  it("does not prompt TopicCreate or TopicMessageSubmit when the API URL is unset", async () => {
    const executeTransaction = vi.fn(async () => ({ transactionId: "0.0.1@1.0" }));
    const { session, mirror } = await wallet("0.0.100", executeTransaction);
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, { apiUrl: null });
    await chat.ensureReady(session);
    await chat.openSelf();
    await chat.sendText("0.0.100", "local note");
    expect(executeTransaction).not.toHaveBeenCalled();
    expect(chat.relayNotice()).toMatch(/VITE_GRAM_API_URL/);
  });

  it("does not prompt TopicCreate or TopicMessageSubmit when the API URL is set", async () => {
    const executeTransaction = vi.fn(async () => ({ transactionId: "0.0.1@1.0" }));
    const { session, mirror } = await wallet("0.0.100", executeTransaction);
    const fake = createFakeV1();
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(session);
    await chat.openSelf();
    expect(executeTransaction).not.toHaveBeenCalled();
  });
});
