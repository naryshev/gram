import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { GroupRecord } from "../src/lib/groups.js";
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
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("chat list consistency", () => {
  it("hides unnamed solo server groups and drops stale local groups owned by this account", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.8101";
    const session = await walletSession(accountId);
    const serverList = [
      {
        id: "conv-phantom",
        kind: "group",
        topicId: "0.0.1000049",
        name: null,
        role: "owner",
        members: [accountId],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "conv-real",
        kind: "group",
        topicId: "0.0.9200",
        name: null,
        role: "owner",
        members: [accountId, "0.0.8102"],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "conv-named-solo",
        kind: "group",
        topicId: "0.0.9201",
        name: "Weekend plan",
        role: "owner",
        members: [accountId],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: serverList });
      }
      return fake.fetch(request);
    };
    localStorage.clear();
    const stale: GroupRecord = {
      id: "conv-stale",
      name: "Old local group",
      topicId: "0.0.9300",
      owner: accountId,
      members: [accountId, "0.0.8103"],
      kind: "group",
    };
    localStorage.setItem(`gram-groups:${accountId}`, JSON.stringify([stale]));
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    const names = chat.listGroups().map((group) => group.name).sort();
    expect(names).toEqual(["Group 0.0.9200", "Weekend plan"]);
    expect(chat.listGroups().some((group) => group.topicId === "0.0.1000049")).toBe(false);
    expect(chat.listGroups().some((group) => group.id === "conv-stale")).toBe(false);
  });

  it("reuses an existing solo server topic for Saved Notes instead of creating another", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.8201";
    const session = await walletSession(accountId);
    let topicCreates = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            {
              id: "conv-self",
              kind: "group",
              topicId: "0.0.1000048",
              name: null,
              role: "owner",
              members: [accountId],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        });
      }
      if (request.method === "POST" && path === "/v1/topics") topicCreates += 1;
      return fake.fetch(request);
    };
    localStorage.clear();
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    const opened = await chat.openSelf();
    expect(opened.topicId).toBe("0.0.1000048");
    expect(topicCreates).toBe(0);
    expect(chat.listGroups()).toEqual([]);
  });
});
