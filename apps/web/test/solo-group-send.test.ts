import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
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

const accountKeys = new Map<string, string>();
function mirror(): MirrorClient {
  return {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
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
}

async function walletSession(accountId: string) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text: string) => {
      const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

const OWNER = "0.0.9690555";
const MEMBER = "0.0.10857167";

function conversationFetch(
  fake: ReturnType<typeof createFakeV1>,
  conversation: Record<string, unknown>,
): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/v1/conversations") {
      const res = await fake.fetch(request);
      const data = res.ok ? ((await res.json()) as { conversations: unknown[] }) : { conversations: [] };
      data.conversations.push(conversation);
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return fake.fetch(request);
  };
}

describe("solo group send", () => {
  it("lets the owner post in a solo group and shows the post in the thread", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const chat = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(await walletSession(OWNER));
    const group = await chat.createGroup("Just me", []);
    expect(group.members).toEqual([OWNER]);
    const sent = await chat.sendGroupText(group.id, "solo hello");
    expect(sent?.text).toBe("solo hello");
    expect((await chat.loadGroupThread(group.id)).map((m) => m.text)).toContain("solo hello");
  });

  it("lets the owner post in a server-created solo group that has no local MLS state", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const base = apiChatOptions(fake);
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...base,
      fetch: conversationFetch(fake, {
        id: "solo-1",
        kind: "group",
        topicId: "0.0.9101",
        name: "Just me",
        role: "owner",
        members: [OWNER],
        pendingMembers: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messageCount: 0,
        lastMessageAt: null,
      }),
    });
    await chat.ensureReady(await walletSession(OWNER));
    await chat.refreshAll();
    expect(chat.listGroups().some((g) => g.id === "solo-1")).toBe(true);
    const sent = await chat.sendGroupText("solo-1", "server solo hello");
    expect(sent?.text).toBe("server solo hello");
    expect((await chat.loadGroupThread("solo-1")).map((m) => m.text)).toContain("server solo hello");
  });

  it("lets the owner post an announcement in a solo Announcements channel", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const base = apiChatOptions(fake);
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...base,
      fetch: conversationFetch(fake, {
        id: "ann-1",
        kind: "channel",
        topicId: "0.0.9100",
        name: "Announcements",
        role: "owner",
        members: [OWNER],
        pendingMembers: [],
        serverId: "server-1",
        isAnnouncement: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messageCount: 0,
        lastMessageAt: null,
      }),
    });
    await chat.ensureReady(await walletSession(OWNER));
    await chat.refreshAll();
    const ann = chat.listGroups().find((g) => g.id === "ann-1");
    expect(ann?.isAnnouncement).toBe(true);
    const sent = await chat.sendGroupText("ann-1", "announcement hello");
    expect(sent?.text).toBe("announcement hello");
    expect((await chat.loadGroupThread("ann-1")).map((m) => m.text)).toContain("announcement hello");
  });

  it("does not let a non-admin post to solo Announcements", async () => {
    const fake = createFakeV1({ enableConversationsList: true });
    const base = apiChatOptions(fake);
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...base,
      fetch: conversationFetch(fake, {
        id: "ann-member",
        kind: "channel",
        topicId: "0.0.9102",
        name: "Announcements",
        role: "member",
        members: [MEMBER],
        pendingMembers: [],
        serverId: "server-1",
        isAnnouncement: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        messageCount: 0,
        lastMessageAt: null,
      }),
    });
    await chat.ensureReady(await walletSession(MEMBER));
    await chat.refreshAll();
    await expect(chat.sendGroupText("ann-member", "not allowed")).rejects.toThrow();
    expect((await chat.loadGroupThread("ann-member")).map((m) => m.text)).not.toContain("not allowed");
  });
});
