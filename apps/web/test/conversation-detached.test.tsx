import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { ConversationSidebar } from "../src/components/ConversationSidebar.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { GroupRecord } from "../src/lib/groups.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import {
  clearReceiptsStore,
  getTopicReceipts,
} from "../src/lib/read-receipts.js";
import { useSession } from "../src/state/session.js";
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

const A = "0.0.9201";
const B = "0.0.9202";
const SERVER = "community-1";

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 0;
  sent: string[][] = [];
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};
  constructor() {
    FakeSocket.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      for (const l of this.listeners.open ?? []) l();
    });
  }
  addEventListener(type: string, listener: (event?: { data?: string }) => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }
  send(data: string) {
    this.sent.push((JSON.parse(data) as { sub: string[] }).sub);
  }
  close() {
    this.readyState = 3;
  }
  emit(data: unknown) {
    for (const l of this.listeners.message ?? []) l({ data: JSON.stringify(data) });
  }
}

function conversation(
  id: string,
  topicId: string,
  name: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    kind: "group",
    topicId,
    name,
    role: "owner",
    members: [A, B],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    serverId: SERVER as string | null,
    ...extra,
  };
}

type Conv = ReturnType<typeof conversation>;

async function setup(localId = "owned") {
  const fake = createFakeV1();
  const session = await walletSession(A);
  let conversations: Conv[] = [
    conversation("owned", "0.0.9301", "Owned community group"),
    conversation("general", "0.0.9302", "General channel", { kind: "channel" }),
    conversation("other", "0.0.9303", "Other standalone", { serverId: null }),
  ];
  let inCommunity = true;
  const communityDeleted = false;
  let holdConversations: Promise<void> | null = null;
  let holdCommunities: Promise<void> | null = null;
  const calls = { conversations: 0, servers: 0 };

  const community = () => ({
    id: SERVER,
    name: "Test community",
    owner: B,
    role: "member",
    groups: conversations
      .filter((c) => inCommunity && attached.has(c.id))
      .map((c) => ({
        id: c.id,
        topicId: c.topicId,
        name: c.name,
        avatarHash: null,
        isAnnouncement: false,
        memberCount: 2,
        isMember: true,
        isPending: false,
        role: "member",
      })),
  });
  // The community keeps listing its attached groups even when the caller is not a member.
  const attached = new Set(["owned", "general"]);
  let extraCommunityGroups: Array<{ id: string; topicId: string; name: string }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/v1/conversations") {
      calls.conversations += 1;
      const snapshot = JSON.stringify({ conversations });
      if (holdConversations) await holdConversations;
      return new Response(snapshot, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (request.method === "GET" && path === "/v1/servers") {
      calls.servers += 1;
      const current = community();
      const groups = [
        ...current.groups,
        ...extraCommunityGroups.map((g) => ({
          ...g,
          avatarHash: null,
          isAnnouncement: false,
          memberCount: 1,
          isMember: false,
          isPending: false,
          role: null,
        })),
      ];
      const snapshot = JSON.stringify({
        servers: inCommunity && !communityDeleted ? [{ ...current, groups }] : [],
      });
      if (holdCommunities) await holdCommunities;
      return new Response(snapshot, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (request.method === "POST" && path === "/v1/servers/" + SERVER + "/leave") {
      inCommunity = false;
      attached.delete("owned");
      conversations = conversations
        .filter((c) => c.id !== "general")
        .map((c) => (c.id === "owned" ? { ...c, serverId: null } : c));
      return new Response(null, { status: 204 });
    }
    return fake.fetch(request);
  };

  if (localId !== "owned") {
    localStorage.setItem(
      "gram-groups:" + A,
      JSON.stringify([
        {
          id: localId,
          name: "Owned community group",
          topicId: "0.0.9301",
          owner: A,
          members: [A, B],
          kind: "group",
          serverId: SERVER,
        },
      ]),
    );
  }

  FakeSocket.sockets = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  const chat = createChatService(mirror(), null, sharedStores(), undefined, {
    ...apiChatOptions(fake),
    fetch: fetchImpl,
  });
  services.push(chat);
  useSession.getState().setSession({
    accountId: A,
    network: "mainnet",
    walletName: "HashPack",
    signMessage: async () => ({ signatureMapB64url: "sig" }),
    executeTransaction: async () => ({ transactionId: "tx" }),
    disconnect: async () => undefined,
  } as never);
  chat.onGroups((next) => useSession.getState().setGroups(next));
  chat.onCommunities?.((next) => useSession.getState().setCommunities(next));
  await chat.ensureReady(session);
  await chat.refreshAll();
  await waitFor(() => {
    const socket = FakeSocket.sockets.at(-1);
    expect(socket?.sent.at(-1)).toEqual(expect.arrayContaining(["0.0.9301", "0.0.9303"]));
  });

  function showSidebar() {
    render(
      <RuntimeProvider runtime={{ chat } as unknown as AppRuntime}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={["/chats"]}>
            <ConversationSidebar />
          </MemoryRouter>
        </QueryClientProvider>
      </RuntimeProvider>,
    );
  }

  return {
    chat,
    calls,
    socket: () => FakeSocket.sockets.at(-1)!,
    showSidebar,
    stored: () => JSON.parse(localStorage.getItem("gram-groups:" + A) ?? "[]") as GroupRecord[],
    detach(id: string) {
      attached.delete(id);
      conversations = conversations.map((c) => (c.id === id ? { ...c, serverId: null } : c));
    },
    kick() {
      inCommunity = false;
      conversations = conversations.filter((c) => c.id === "other");
    },
    revoke(id: string) {
      attached.delete(id);
      conversations = conversations.filter((c) => c.id !== id);
    },
    addOutsideGroup() {
      extraCommunityGroups = [{ id: "outside", topicId: "0.0.9309", name: "Outside group" }];
    },
    removeOutsideGroup() {
      extraCommunityGroups = [];
    },
    hold(kind: "conversations" | "communities" | "both" = "both") {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      if (kind !== "communities") holdConversations = gate;
      if (kind !== "conversations") holdCommunities = gate;
      return () => {
        holdConversations = null;
        holdCommunities = null;
        release();
      };
    },
  };
}

const services: ReturnType<typeof createChatService>[] = [];

beforeEach(() => {
  localStorage.clear();
  clearReceiptsStore();
});
afterEach(() => {
  cleanup();
  for (const chat of services.splice(0)) chat.disconnect();
  useSession.getState().setCommunities([]);
  useSession.getState().setGroups([]);
  useSession.getState().setSession(null);
  clearReceiptsStore();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function receipt(socket: FakeSocket, conversationId: string, topicId: string) {
  socket.emit({
    type: "receipt",
    conversationId,
    topicId,
    account: B,
    deliveredSeq: 1,
    seenSeq: 1,
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
}

describe("conversation_detached", () => {
  it("removes the conversation, thread, receipts and subscription, then restores it as a normal group", async () => {
    const t = await setup("local-owned");
    const socket = t.socket();
    receipt(socket, "owned", "0.0.9301");
    receipt(socket, "other", "0.0.9303");
    expect(Object.keys(getTopicReceipts("0.0.9301"))).toEqual([B]);
    localStorage.setItem(
      "gram-threads:" + A,
      JSON.stringify({
        ...JSON.parse(localStorage.getItem("gram-threads:" + A) ?? "{}"),
        "group:local-owned": "0.0.9301",
      }),
    );
    localStorage.setItem(
      "gram-bubbles:" + A,
      JSON.stringify({ "group:local-owned": [{ id: "m1", text: "saved history" }] }),
    );
    t.showSidebar();
    await waitFor(() => expect(screen.getByText("Other standalone")).toBeTruthy());
    expect(screen.queryByText("Owned community group")).toBeNull();

    const before = { ...t.calls };
    const release = t.hold();
    t.detach("owned");
    socket.emit({
      type: "conversation_detached",
      conversationId: "owned",
      topicId: "0.0.9301",
      serverId: SERVER,
    });

    expect(t.chat.listGroups().map((g) => g.id)).not.toContain("local-owned");
    expect(t.stored().map((g) => g.id)).not.toContain("local-owned");
    expect(JSON.parse(localStorage.getItem("gram-threads:" + A) ?? "{}")).not.toHaveProperty([
      "group:local-owned",
    ]);
    expect(getTopicReceipts("0.0.9301")).toEqual({});
    expect(Object.keys(getTopicReceipts("0.0.9303"))).toEqual([B]);
    expect(socket.sent.at(-1)).not.toContain("0.0.9301");
    expect(socket.sent.at(-1)).toContain("0.0.9303");
    expect(t.chat.listServers()[0]?.groups?.map((g) => g.id)).not.toContain("owned");

    await waitFor(() => {
      expect(t.calls.conversations).toBeGreaterThan(before.conversations);
      expect(t.calls.servers).toBeGreaterThan(before.servers);
    });
    release();

    await waitFor(() => {
      const group = t.chat.listGroups().find((g) => g.id === "local-owned");
      expect(group).toMatchObject({ kind: "group", topicId: "0.0.9301" });
      expect(group?.serverId).toBeUndefined();
      expect(socket.sent.at(-1)).toContain("0.0.9301");
    });
    expect(t.chat.cachedThreadBubbles()["group:local-owned"]?.[0]?.text).toBe("saved history");
    await waitFor(() => expect(screen.getByText("Owned community group")).toBeTruthy());
    expect(screen.queryByText("General channel")).toBeNull();
  });

  it("handles a null topic id by clearing the community entry without touching other conversations", async () => {
    const t = await setup();
    t.addOutsideGroup();
    await t.chat.refreshCommunities?.();
    expect(t.chat.listServers()[0]?.groups?.map((g) => g.id)).toContain("outside");
    receipt(t.socket(), "other", "0.0.9303");
    t.removeOutsideGroup();
    const before = { ...t.calls };
    const release = t.hold();

    t.socket().emit({
      type: "conversation_detached",
      conversationId: "outside",
      topicId: null,
      serverId: SERVER,
    });

    expect(t.chat.listServers()[0]?.groups?.map((g) => g.id)).not.toContain("outside");
    expect(
      t.chat
        .listGroups()
        .map((g) => g.id)
        .sort(),
    ).toEqual(["general", "other", "owned"]);
    expect(Object.keys(getTopicReceipts("0.0.9303"))).toEqual([B]);
    await waitFor(() => {
      expect(t.calls.conversations).toBeGreaterThan(before.conversations);
      expect(t.calls.servers).toBeGreaterThan(before.servers);
    });
    release();
    await waitFor(() =>
      expect(t.chat.listServers()[0]?.groups?.map((g) => g.id)).not.toContain("outside"),
    );
    expect(t.socket().sent.at(-1)).toContain("0.0.9303");
  });

  it("ignores list responses requested before the detach event", async () => {
    const t = await setup();
    const release = t.hold();
    const staleRefresh = t.chat.refreshAll();
    t.revoke("owned");
    // Let the event's own refresh see current data while the earlier requests stay held.
    t.socket().emit({
      type: "conversation_detached",
      conversationId: "owned",
      topicId: "0.0.9301",
      serverId: SERVER,
    });
    release();
    await staleRefresh;
    await waitFor(() => {
      expect(t.chat.listGroups().map((g) => g.id)).not.toContain("owned");
      expect(t.chat.listServers()[0]?.groups?.map((g) => g.id)).not.toContain("owned");
    });
    expect(t.socket().sent.at(-1)).not.toContain("0.0.9301");
  });

  it("keeps the conversation removed when the server no longer lists the account", async () => {
    const t = await setup();
    receipt(t.socket(), "owned", "0.0.9301");
    t.revoke("owned");
    t.socket().emit({
      type: "conversation_detached",
      conversationId: "owned",
      topicId: "0.0.9301",
      serverId: SERVER,
    });
    await t.chat.refreshAll();
    expect(t.chat.listGroups().map((g) => g.id)).not.toContain("owned");
    expect(getTopicReceipts("0.0.9301")).toEqual({});
    expect(t.socket().sent.at(-1)).not.toContain("0.0.9301");
  });
});

describe("community kicks and leaves", () => {
  it("keeps an owned group in Chats as a normal group after a voluntary leave", async () => {
    const t = await setup();
    t.showSidebar();
    await waitFor(() => expect(screen.getByText("Other standalone")).toBeTruthy());
    expect(screen.queryByText("Owned community group")).toBeNull();

    await t.chat.leaveCommunity!(SERVER);

    expect(t.chat.listGroups().find((g) => g.id === "owned")).toMatchObject({ kind: "group" });
    expect(t.chat.listGroups().find((g) => g.id === "owned")?.serverId).toBeUndefined();
    expect(t.chat.listGroups().map((g) => g.id)).not.toContain("general");
    await waitFor(() => expect(screen.getByText("Owned community group")).toBeTruthy());
    expect(screen.queryByText("General channel")).toBeNull();
  });

  it("shows detached channels as normal groups after a refresh without the event", async () => {
    const t = await setup();
    t.detach("general");
    t.detach("owned");
    await t.chat.refreshAll();
    const general = t.chat.listGroups().find((g) => g.id === "general");
    expect(general?.kind).toBe("group");
    expect(general?.serverId).toBeUndefined();
    t.showSidebar();
    await waitFor(() => {
      expect(screen.getByText("#General channel")).toBeTruthy();
      expect(screen.getByText("Owned community group")).toBeTruthy();
    });
  });

  it("removes every community group, including owned ones, after a kick", async () => {
    const t = await setup();
    receipt(t.socket(), "owned", "0.0.9301");
    t.showSidebar();
    await waitFor(() => expect(screen.getByText("Other standalone")).toBeTruthy());

    t.kick();
    await t.chat.refreshAll();

    expect(t.chat.listGroups().map((g) => g.id)).toEqual(["other"]);
    expect(t.stored().map((g) => g.id)).toEqual(["other"]);
    expect(t.chat.listServers()).toEqual([]);
    expect(getTopicReceipts("0.0.9301")).toEqual({});
    expect(t.socket().sent.at(-1)).not.toContain("0.0.9301");
    await waitFor(() => expect(screen.queryByText("Test community")).toBeNull());
    expect(screen.queryByText("Owned community group")).toBeNull();
  });
});
