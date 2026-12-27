import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";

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

describe("default self-chat", () => {
  it("opens Saved Notes on the connected wallet and round-trips a self-note", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const key = PrivateKey.generateED25519();
    const session = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
    });
    const mirror: MirrorClient = {
      async getAccount(id) {
        return {
          accountId: id,
          tinybars: 1n,
          hbar: "0",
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
    const chat = createChatService(mirror, null, stores(), undefined, { apiUrl: null });
    await chat.ensureReady(session);
    const opened = await chat.openSelf();
    expect(opened.topicId).toBeTruthy();
    await chat.sendText("0.0.100", "note to self");
    const bubbles = await chat.loadThread("0.0.100");
    expect(bubbles.some((bubble) => bubble.text === "note to self")).toBe(true);
  });
});
