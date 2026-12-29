import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { setActiveServerAccount, upsertServer } from "../src/lib/servers.js";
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

const A = "0.0.9001";
const LOCAL = "local-only-server";

type Body = Record<string, unknown>;

async function setup(
  options: {
    lookup?: "ok" | 403 | 404 | 500;
    owner?: string;
    pendingAllowed?: boolean;
    transient?: 500 | 429 | "network";
    rejectBound?: 403 | 404 | 500;
  } = {},
) {
  const fake = createFakeV1();
  const session = await walletSession(A);
  const posts: Body[] = [];
  const lookups: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const failure = (status: number) =>
      jsonResponse(
        {
          error: {
            code: status === 404 ? "NOT_FOUND" : status === 403 ? "FORBIDDEN" : "INTERNAL",
            message: "rejected",
          },
        },
        status,
      );
    if (request.method === "GET" && path === "/v1/conversations") {
      return jsonResponse({ conversations: [] });
    }
    if (request.method === "GET" && path.startsWith("/v1/servers/")) {
      lookups.push(path);
      const isAdminCheck = path.endsWith("/pending");
      if (options.transient && isAdminCheck === Boolean(options.owner && options.owner !== A)) {
        if (options.transient === "network") throw new TypeError("Failed to fetch");
        return jsonResponse(
          {
            error: {
              code: options.transient === 429 ? "RATE_LIMITED" : "INTERNAL",
              message: "temporarily unavailable",
            },
          },
          options.transient,
        );
      }
      if (path.endsWith("/pending")) {
        return options.pendingAllowed ? jsonResponse({ accounts: [] }) : failure(403);
      }
      const id = decodeURIComponent(path.slice("/v1/servers/".length));
      if (options.lookup === 403 || options.lookup === 404 || options.lookup === 500) {
        return failure(options.lookup);
      }
      if (id === LOCAL) return failure(404);
      return jsonResponse({ id, name: "Backend server", owner: options.owner ?? A });
    }
    if (request.method === "POST" && path === "/v1/groups") {
      const sent = (await request.clone().json()) as Body;
      posts.push(sent);
      if (sent.serverId && options.rejectBound) return failure(options.rejectBound);
    }
    return fake.fetch(request);
  };
  const chat = createChatService(mirror(), null, sharedStores(), undefined, {
    ...apiChatOptions(fake),
    fetch: fetchImpl,
  });
  await chat.ensureReady(session);
  const seed = (id: string, owner = A) =>
    upsertServer(
      {
        id,
        name: "Seeded",
        owner,
        admins: [...new Set([owner, A])],
        members: [A],
        pending: [],
        channels: [],
      },
      A,
    );
  return { chat, posts, lookups, seed };
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  setActiveServerAccount(null);
  localStorage.clear();
});

describe("channel creation and server registration", () => {
  it("sends serverId and channelId for a newly registered backend server and its later channels", async () => {
    const { chat, posts } = await setup();
    const server = await chat.createServer("Registered");
    const general = server.channels[0]!;
    expect(posts).toEqual([
      { name: "#general", members: [A], serverId: server.id, channelId: general.id },
    ]);

    const updated = await chat.createChannel(server.id, "news");
    const news = updated.channels.find((channel) => channel.name === "news")!;
    expect(posts[1]).toEqual({
      name: "#news",
      members: [A],
      serverId: server.id,
      channelId: news.id,
    });
    expect(
      chat
        .listGroups()
        .map((group) => group.name)
        .sort(),
    ).toEqual(["#general", "#news"]);
  });

  it("sends serverId and channelId for a registered server where the caller is a backend admin", async () => {
    const { chat, posts, seed } = await setup({ owner: "0.0.9002", pendingAllowed: true });
    seed("shared-server", "0.0.9002");
    const updated = await chat.createChannel("shared-server", "admin");
    expect(posts).toEqual([
      { name: "#admin", members: [A], serverId: "shared-server", channelId: updated.channels[0]!.id },
    ]);
  });

  it.each([404, 403] as const)(
    "uses the previous request shape for a local-only server (lookup %i)",
    async (status) => {
      const { chat, posts, seed, lookups } = await setup({ lookup: status });
      seed(LOCAL);
      const updated = await chat.createChannel(LOCAL, "local");
      expect(lookups).toEqual([`/v1/servers/${LOCAL}`]);
      expect(posts).toEqual([{ name: "#local", members: [A] }]);
      const channel = updated.channels[0]!;
      expect(chat.listGroups().find((group) => group.id === channel.groupId)).toMatchObject({
        kind: "channel",
        serverId: LOCAL,
        name: "#local",
      });

      await chat.createGroup("Plain", []);
      expect(posts[1]).toEqual({ name: "Plain", members: [A] });
    },
  );

  it.each([
    ["server lookup", 500],
    ["server lookup", 429],
    ["server lookup", "network"],
    ["admin check", 500],
    ["admin check", 429],
    ["admin check", "network"],
  ] as const)(
    "creates nothing and can be retried when the %s fails with %s",
    async (stage, failure) => {
      const admin = stage === "admin check";
      const options: {
        transient?: 500 | 429 | "network";
        owner?: string;
        pendingAllowed?: boolean;
      } = {
        transient: failure,
        ...(admin ? { owner: "0.0.9002", pendingAllowed: true } : {}),
      };
      const { chat, posts, seed, lookups } = await setup(options);
      seed("backend-server", admin ? "0.0.9002" : A);

      await expect(chat.createChannel("backend-server", "retry")).rejects.toThrow(
        "Could not check the server. No channel was created. Please try again.",
      );
      expect(posts).toEqual([]);
      expect(chat.listGroups()).toEqual([]);
      expect(chat.listServers().find((server) => server.id === "backend-server")?.channels).toEqual(
        [],
      );
      if (admin) expect(lookups).toContain("/v1/servers/backend-server/pending");

      await chat.createGroup("Plain", []);
      expect(posts).toEqual([{ name: "Plain", members: [A] }]);

      delete options.transient;
      const updated = await chat.createChannel("backend-server", "retry");
      expect(updated.channels).toHaveLength(1);
      expect(posts[1]).toEqual({
        name: "#retry",
        members: [A],
        serverId: "backend-server",
        channelId: updated.channels[0]!.id,
      });
    },
  );

  it("uses the previous request shape when the caller is only a local admin", async () => {
    const { chat, posts, seed } = await setup({ owner: "0.0.9002", pendingAllowed: false });
    seed("shared-server", "0.0.9002");
    await chat.createChannel("shared-server", "local-admin");
    expect(posts).toEqual([{ name: "#local-admin", members: [A] }]);
  });

  it.each([403, 404] as const)(
    "falls back to the previous request shape when the bound request returns %i",
    async (status) => {
      const { chat, posts, seed } = await setup({ rejectBound: status });
      seed("backend-server");
      const updated = await chat.createChannel("backend-server", "fallback");
      const channel = updated.channels[0]!;
      expect(posts).toEqual([
        { name: "#fallback", members: [A], serverId: "backend-server", channelId: channel.id },
        { name: "#fallback", members: [A] },
      ]);
      expect(chat.listGroups().find((group) => group.id === channel.groupId)?.name).toBe(
        "#fallback",
      );

      posts.length = 0;
      const server = await chat.createServer("New server");
      expect(posts).toEqual([
        { name: "#general", members: [A], serverId: server.id, channelId: server.channels[0]!.id },
        { name: "#general", members: [A] },
      ]);
    },
  );

  it("does not retry with the previous request shape after a server error", async () => {
    const { chat, posts, seed } = await setup({ rejectBound: 500 });
    seed("backend-server");
    await expect(chat.createChannel("backend-server", "broken")).rejects.toBeTruthy();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.serverId).toBe("backend-server");
  });
});
