import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function storeFactory(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

describe("two-device DM send and delivery", () => {
  it("delivers a DM from Device A to Device B and recovers when Device A loses local MLS state", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const ALICE = "0.0.9690555";
    const BOB = "0.0.10857167";

    const keys: Record<string, string> = {
      [ALICE]: aliceKey.publicKey.toStringRaw(),
      [BOB]: bobKey.publicKey.toStringRaw(),
    };

    const v1 = createFakeV1();
    const mirror: MirrorClient = {
      async getAccount(accountId) {
        const keyHex = keys[accountId];
        if (!keyHex) return null;
        return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const makeWallet = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const sig = key.sign(new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`));
          return { signatureMapB64url: encodeBase64Url(sig) };
        },
        async executeTransaction() {
          return { transactionId: `${accountId}@1700000000.000000001` };
        },
      });

    const aliceWallet = makeWallet(ALICE, aliceKey);
    const bobWallet = makeWallet(BOB, bobKey);

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Device A opens DM with Device B and sends a message.
    await aliceChat.openPeer(BOB);
    const sent1 = await aliceChat.sendText(BOB, "hello from device A");
    expect(sent1?.text).toBe("hello from device A");
    expect(sent1?.delivered).toBe(true);

    // Device B polls inbox + loads thread and receives Device A's message.
    await bobChat.pollInbox();
    const bobThread1 = await bobChat.loadThread(ALICE);
    expect(bobThread1.some((m) => m.text === "hello from device A")).toBe(true);

    // Simulate Device A revoking the lost device and re-linking on a fresh device (empty local keystore).
    const aliceDevices = await aliceChat.listDevices();
    if (aliceDevices[0]) await aliceChat.revokeDevice(aliceDevices[0].deviceId);
    sessionStorage.clear();
    const aliceRelinked = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await aliceRelinked.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceRelinked.openPeer(BOB);
    const sent2 = await aliceRelinked.sendText(BOB, "hello after relink");
    expect(sent2?.text).toBe("hello after relink");

    await bobChat.pollInbox();
    const bobThread2 = await bobChat.loadThread(ALICE);
    expect(bobThread2.some((m) => m.text === "hello after relink")).toBe(true);
  });
});
