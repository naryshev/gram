import { describe, expect, it } from "vitest";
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
});
