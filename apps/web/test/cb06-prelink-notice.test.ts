import { afterEach, describe, expect, it } from "vitest";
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

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

async function makeHarness() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const ALICE = "0.0.910001";
  const BOB = "0.0.910002";
  const keys: Record<string, string> = {
    [ALICE]: aliceKey.publicKey.toStringRaw(),
    [BOB]: bobKey.publicKey.toStringRaw(),
  };
  const v1 = createFakeV1({ enableConversationsList: true });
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
        const sig = key.sign(
          new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`),
        );
        return { signatureMapB64url: encodeBase64Url(sig) };
      },
      async executeTransaction() {
        return { transactionId: `${accountId}@1700000000.000000001` };
      },
    });
  return {
    ALICE,
    BOB,
    v1,
    mirror,
    aliceWallet: makeWallet(ALICE, aliceKey),
    bobWallet: makeWallet(BOB, bobKey),
  };
}

describe("CB-06 pre-link notice only when earlier messages cannot decrypt", () => {
  it("does not mark a DM undecryptable when both devices were linked before any messages", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await bobChat.pollInbox();
    expect(bobChat.hasActiveDm?.(ALICE)).toBe(true);

    const texts = ["d1a-1", "d1a-2", "d1a-3", "d1b-off-1", "d1b-off-2", "d1b-off-3", "d1b-off-4", "d1b-off-5"];
    for (const text of texts) {
      await aliceChat.sendText(BOB, text);
    }

    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(texts);
    expect(bobChat.hasUndecryptableMessages?.(ALICE)).toBe(false);
    expect((await aliceChat.loadThread(BOB)).map((item) => item.text)).toEqual(texts);
    expect(aliceChat.hasUndecryptableMessages?.(BOB)).toBe(false);
  });

  it("does not stick the pre-link flag when the DM is loaded before the Welcome is applied", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    let holdInbox = false;
    const conversationTopics = new Set<string>();
    const bobFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const topicMatch = url.pathname.match(/^\/v1\/topics\/([^/]+)\/messages$/);
      if (holdInbox && req.method === "GET" && topicMatch && !conversationTopics.has(topicMatch[1]!)) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const res = await v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/conversations" && res.ok) {
        const body = (await res.clone().json()) as { conversations?: Array<{ topicId?: string }> };
        for (const conv of body.conversations ?? []) {
          if (conv.topicId) conversationTopics.add(conv.topicId);
        }
      }
      return res;
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: bobFetch,
    });

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "d1a-1");
    await aliceChat.sendText(BOB, "d1a-2");

    holdInbox = true;
    await bobChat.refreshAll();
    expect(await bobChat.loadThread(ALICE)).toEqual([]);

    holdInbox = false;
    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(["d1a-1", "d1a-2"]);
    expect(bobChat.hasUndecryptableMessages?.(ALICE)).toBe(false);
  });
});
