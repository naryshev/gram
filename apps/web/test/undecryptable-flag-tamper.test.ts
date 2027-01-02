import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { decodeBase64Url, decodeEnvelope, encodeBase64Url, EnvelopeKind } from "@gram/protocol";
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

function tamperFetch(
  v1: { fetch: typeof fetch },
  topicId: () => string,
  enabled: () => boolean,
): typeof fetch {
  let lastApp: { consensusTimestamp: string; payload: string } | null = null;
  return async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const res = await v1.fetch(req);
    const topic = topicId();
    if (topic && req.method === "GET" && url.pathname === `/v1/topics/${topic}/messages` && res.ok) {
      const body = (await res.clone().json()) as {
        messages: Array<{ firstSeq: number; lastSeq: number; consensusTimestamp: string; payload: string }>;
      };
      for (const message of body.messages) {
        const raw = decodeBase64Url(message.payload);
        if (raw && decodeEnvelope(raw)?.kind === EnvelopeKind.MLS_APP) {
          lastApp = { consensusTimestamp: message.consensusTimestamp, payload: message.payload };
        }
      }
      if (enabled() && lastApp) {
        const after = Number(url.searchParams.get("after") ?? "0");
        const nextSeq = Math.max(after, ...body.messages.map((message) => message.lastSeq), 0) + 1;
        body.messages.push({
          firstSeq: nextSeq,
          lastSeq: nextSeq,
          consensusTimestamp: lastApp.consensusTimestamp,
          payload: lastApp.payload,
        });
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return res;
  };
}

describe("undecryptable flag survives tamper and reload", () => {
  it("keeps the DM flag when a tampered message reuses a cached send timestamp", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    let topic = "";
    let tamper = false;
    const aliceStores = storeFactory();
    const aliceChat = createChatService(mirror, "0.0.77", aliceStores, undefined, {
      ...apiChatOptions(v1),
      fetch: tamperFetch(v1, () => topic, () => tamper),
    });
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });
    const opened = await aliceChat.openPeer(BOB);
    topic = opened.topicId ?? "";
    await bobChat.pollInbox();
    await aliceChat.sendText(BOB, "cached send");
    await aliceChat.loadThread(BOB);
    expect(aliceChat.hasUndecryptableMessages?.(BOB)).toBe(false);

    tamper = true;
    await aliceChat.loadThread(BOB);
    expect(aliceChat.hasUndecryptableMessages?.(BOB)).toBe(true);

    aliceChat.disconnect();
    const reloaded = createChatService(mirror, "0.0.77", aliceStores, undefined, {
      ...apiChatOptions(v1),
      fetch: tamperFetch(v1, () => topic, () => tamper),
    });
    await reloaded.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await reloaded.loadThread(BOB);
    expect(reloaded.hasUndecryptableMessages?.(BOB)).toBe(true);
  });

  it("keeps the group flag when a tampered message reuses a cached send timestamp", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    let topic = "";
    let tamper = false;
    const aliceStores = storeFactory();
    const aliceChat = createChatService(mirror, "0.0.77", aliceStores, undefined, {
      ...apiChatOptions(v1),
      fetch: tamperFetch(v1, () => topic, () => tamper),
    });
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });
    const group = await aliceChat.createGroup("Tamper Group", [BOB]);
    topic = group.topicId;
    await bobChat.pollInbox();
    await aliceChat.sendGroupText(group.id, "cached group send");
    await aliceChat.loadGroupThread(group.id);
    expect(aliceChat.hasUndecryptableMessages?.(`group:${group.id}`)).toBe(false);

    tamper = true;
    await aliceChat.loadGroupThread(group.id);
    expect(aliceChat.hasUndecryptableMessages?.(`group:${group.id}`)).toBe(true);

    aliceChat.disconnect();
    const reloaded = createChatService(mirror, "0.0.77", aliceStores, undefined, {
      ...apiChatOptions(v1),
      fetch: tamperFetch(v1, () => topic, () => tamper),
    });
    await reloaded.ensureReady(aliceWallet, { explicitDeviceLink: true });
    const reloadedGroup = reloaded.listGroups().find((item) => item.topicId === group.topicId);
    expect(reloadedGroup).toBeTruthy();
    await reloaded.loadGroupThread(reloadedGroup!.id);
    expect(reloaded.hasUndecryptableMessages?.(`group:${reloadedGroup!.id}`)).toBe(true);
  });

  it("delivers the first DM when both peers open the conversation together", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await Promise.all([aliceChat.openPeer(BOB), bobChat.openPeer(ALICE)]);
    await aliceChat.sendText(BOB, "d1a-1");
    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(["d1a-1"]);
    expect(bobChat.hasUndecryptableMessages?.(ALICE)).toBe(false);
    await bobChat.sendText(ALICE, "b1");
    await aliceChat.pollInbox();
    expect((await aliceChat.loadThread(BOB)).map((item) => item.text)).toEqual(["d1a-1", "b1"]);
  });

  it("delivers the first DM after the Welcome arrives and does not keep a pre-link flag", async () => {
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

    holdInbox = true;
    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "d1a-1");
    await bobChat.refreshAll();
    const beforeWelcome = await bobChat.loadThread(ALICE);
    expect(beforeWelcome.map((item) => item.text)).toEqual([]);

    holdInbox = false;
    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(["d1a-1"]);
    expect(bobChat.hasUndecryptableMessages?.(ALICE)).toBe(false);
  });

  it("reload of a fully delivered DM does not show the pre-link notice", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const aliceStores = storeFactory();
    const bobStores = storeFactory();
    let alice = createChatService(mirror, "0.0.77", aliceStores, undefined, apiChatOptions(v1));
    let bob = createChatService(mirror, "0.0.77", bobStores, undefined, apiChatOptions(v1));

    await alice.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob.ensureReady(bobWallet, { explicitDeviceLink: true });
    await alice.openPeer(BOB);
    await alice.sendText(BOB, "m1");
    await bob.pollInbox();
    expect((await bob.loadThread(ALICE)).map((item) => item.text)).toEqual(["m1"]);
    await bob.sendText(ALICE, "b1");
    await alice.sendText(BOB, "m2");
    expect((await alice.loadThread(BOB)).map((item) => item.text)).toEqual(["m1", "b1", "m2"]);
    expect((await bob.loadThread(ALICE)).map((item) => item.text)).toEqual(["m1", "b1", "m2"]);
    expect(alice.hasUndecryptableMessages?.(BOB)).toBe(false);
    expect(bob.hasUndecryptableMessages?.(ALICE)).toBe(false);

    for (let i = 0; i < 2; i += 1) {
      bob.disconnect();
      bob = createChatService(mirror, "0.0.77", bobStores, undefined, apiChatOptions(v1));
      await bob.ensureReady(bobWallet, { explicitDeviceLink: true });
      expect((await bob.loadThread(ALICE)).map((item) => item.text)).toEqual(["m1", "b1", "m2"]);
      expect(bob.hasUndecryptableMessages?.(ALICE)).toBe(false);

      alice.disconnect();
      alice = createChatService(mirror, "0.0.77", aliceStores, undefined, apiChatOptions(v1));
      await alice.ensureReady(aliceWallet, { explicitDeviceLink: true });
      expect((await alice.loadThread(BOB)).map((item) => item.text)).toEqual(["m1", "b1", "m2"]);
      expect(alice.hasUndecryptableMessages?.(BOB)).toBe(false);
    }
  });
});
