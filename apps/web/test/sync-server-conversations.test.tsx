import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import userEvent from "@testing-library/user-event";
import { screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { GroupRecord } from "../src/lib/groups.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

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

interface ServerConversation {
  id: string;
  kind: "dm" | "group" | "channel";
  topicId: string;
  name: string | null;
  role: "owner" | "admin" | "member";
  members: string[];
  createdAt: string;
  updatedAt: string;
}

function serverGroup(
  id: string,
  topicId: string,
  members: string[],
  extra: Partial<ServerConversation> = {},
): ServerConversation {
  return {
    id,
    kind: "group",
    topicId,
    name: null,
    role: "owner",
    members,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...extra,
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function storedGroups(accountId: string): GroupRecord[] {
  const raw = localStorage.getItem(`gram-groups:${accountId}`);
  return raw ? (JSON.parse(raw) as GroupRecord[]) : [];
}

describe("Sync server groups from GET /v1/conversations", () => {
  it("restores a server group into groups, GROUP_KEY, and onGroups when localStorage is empty", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.7101";
    const session = await walletSession(accountId);
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        calls.push(path);
        expect(request.headers.get("authorization")).toMatch(/^Bearer /);
        return jsonResponse({
          conversations: [
            serverGroup("conv-remote-1", "0.0.9101", [accountId, "0.0.7102"]),
            serverGroup("conv-named", "0.0.9102", [accountId], { name: "Named on server" }),
            { ...serverGroup("conv-dm", "0.0.9103", [accountId, "0.0.7103"]), kind: "dm" },
          ],
        });
      }
      return fake.fetch(request);
    };
    localStorage.clear();
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.name)));

    await chat.ensureReady(session);

    expect(calls.length).toBeGreaterThan(0);
    const groups = chat.listGroups();
    expect(groups.map((g) => g.id).sort()).toEqual(["conv-named", "conv-remote-1"]);
    expect(groups.find((g) => g.id === "conv-remote-1")).toMatchObject({
      name: "Group with 0.0.7102",
      topicId: "0.0.9101",
      kind: "group",
      members: [accountId, "0.0.7102"],
    });
    expect(groups.find((g) => g.id === "conv-named")?.name).toBe("Named on server");
    expect(storedGroups(accountId).map((g) => g.id).sort()).toEqual([
      "conv-named",
      "conv-remote-1",
    ]);
    expect(emitted.at(-1)?.sort()).toEqual(["Group with 0.0.7102", "Named on server"]);
    // Newly discovered group topics are watched for realtime updates.
    expect(chat.watchedTopics()).toEqual(expect.arrayContaining(["0.0.9101", "0.0.9102"]));
  });

  it("preserves the local group name and id when the server lists the same group", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.7201";
    const session = await walletSession(accountId);
    let serverList: ServerConversation[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: serverList });
      }
      return fake.fetch(request);
    };
    const options = { ...apiChatOptions(fake), fetch: fetchImpl };
    const chat1 = createChatService(mirror(), null, stores, undefined, options);
    await chat1.ensureReady(session);
    const created = await chat1.createGroup("Local Crew Name", []);
    chat1.disconnect();

    // Server knows the group (same conversation id + topic) but has no name for it.
    serverList = [serverGroup(created.id, created.topicId, created.members)];
    const chat2 = createChatService(mirror(), null, stores, undefined, options);
    await chat2.ensureReady(session);
    expect(chat2.listGroups()).toHaveLength(1);
    expect(chat2.listGroups()[0]).toMatchObject({ id: created.id, name: "Local Crew Name" });
    expect(storedGroups(accountId).map((g) => g.name)).toEqual(["Local Crew Name"]);

    await chat2.refreshAll();
    expect(chat2.listGroups().map((g) => g.name)).toEqual(["Local Crew Name"]);
  });

  it("refreshAll pulls a server group that is missing locally", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.7301";
    const session = await walletSession(accountId);
    let serverList: ServerConversation[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: serverList });
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    expect(chat.listGroups()).toEqual([]);

    serverList = [serverGroup("conv-later", "0.0.9301", [accountId, "0.0.7302"])];
    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.name)));
    await chat.refreshAll();
    expect(chat.listGroups().map((g) => g.name)).toEqual(["Group with 0.0.7302"]);
    expect(storedGroups(accountId).map((g) => g.id)).toEqual(["conv-later"]);
    expect(emitted.at(-1)).toEqual(["Group with 0.0.7302"]);
    expect(chat.watchedTopics()).toContain("0.0.9301");
  });

  it("a failing GET /v1/conversations never breaks ensureReady or refreshAll", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.7401";
    const session = await walletSession(accountId);
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ error: { code: "INTERNAL", message: "boom" } }, 500);
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    await chat.createGroup("Still Here", []);
    await expect(chat.refreshAll()).resolves.toBeUndefined();
    expect(chat.listGroups().map((g) => g.name)).toEqual(["Still Here"]);
  });
});

describe("Sync server groups: wallet-switch staleness", () => {
  function heldConversationsFetch(fake: ReturnType<typeof createFakeV1>, holder: string) {
    const state: { hold: boolean; release: (() => void) | null; heldAccount: string | null } = {
      hold: false,
      release: null,
      heldAccount: null,
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        if (state.hold) {
          state.hold = false;
          state.heldAccount = holder;
          await new Promise<void>((resolve) => {
            state.release = resolve;
          });
          return jsonResponse({
            conversations: [serverGroup("conv-a-secret", "0.0.9501", [holder])],
          });
        }
        return jsonResponse({ conversations: [] });
      }
      return fake.fetch(request);
    };
    return { state, fetchImpl };
  }

  it("a slow Account A conversationsList resolving after switch to Account B never writes A's groups into B", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const a = await walletSession("0.0.7501");
    const b = await walletSession("0.0.7502");
    const { state, fetchImpl } = heldConversationsFetch(fake, "0.0.7501");
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.id)));

    state.hold = true;
    const lateA = chat.ensureReady(a);
    await vi.waitFor(() => expect(state.release).not.toBeNull());

    await chat.ensureReady(b);
    await chat.createGroup("B Group", []);
    expect(chat.listGroups().map((g) => g.name)).toEqual(["B Group"]);
    const bIndex = emitted.findIndex((s) => s.length === 1 && s[0] !== "conv-a-secret");

    state.release!();
    await lateA.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(chat.listGroups().map((g) => g.name)).toEqual(["B Group"]);
    expect(storedGroups("0.0.7502").map((g) => g.id)).not.toContain("conv-a-secret");
    expect(storedGroups("0.0.7502").map((g) => g.name)).toEqual(["B Group"]);
    for (const snapshot of emitted.slice(Math.max(bIndex, 0))) {
      expect(snapshot).not.toContain("conv-a-secret");
    }
  });

  it("a slow Account A refreshAll conversationsList resolving after logout never repopulates groups", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const a = await walletSession("0.0.7601");
    const { state, fetchImpl } = heldConversationsFetch(fake, "0.0.7601");
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(a);
    expect(chat.listGroups()).toEqual([]);

    state.hold = true;
    const late = chat.refreshAll();
    await vi.waitFor(() => expect(state.release).not.toBeNull());
    chat.disconnect();
    expect(chat.listGroups()).toEqual([]);

    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.id)));
    state.release!();
    await late.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(chat.listGroups()).toEqual([]);
    expect(storedGroups("0.0.7601").map((g) => g.id)).not.toContain("conv-a-secret");
    for (const snapshot of emitted) expect(snapshot).not.toContain("conv-a-secret");
  });
});

describe("AppShell Refresh button", () => {
  it("calls runtime.chat.refreshAll() so server-synced groups are pulled", async () => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    const refreshAll = vi.spyOn(runtime.chat, "refreshAll");
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);
    await waitFor(() => expect(refreshAll).toHaveBeenCalled());
    await waitFor(() =>
      expect(document.querySelector(".refresh-live")).toHaveTextContent("Chats refreshed"),
    );
  });
});

describe("PR #40 review B1: server sync before the MLS Welcome must not duplicate the group", () => {
  it("syncServerGroups() then pollInbox() Welcome leaves exactly one group for the topic, with joined MLS state", async () => {
    const { createMemoryBlobStore } = await import("../src/adapters/blob-store.js");
    const fake = createFakeV1();
    localStorage.clear();
    const A = "0.0.8100";
    const B = "0.0.8200";
    const C = "0.0.8300";
    const [sa, sb, sc] = [await walletSession(A), await walletSession(B), await walletSession(C)];
    let bobList: unknown[] = [];
    const bobFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET" && new URL(req.url).pathname === "/v1/conversations") {
        return jsonResponse({ conversations: bobList });
      }
      return fake.fetch(req);
    };
    const blobs = createMemoryBlobStore();
    const alice = createChatService(mirror(), null, sharedStores(), blobs, apiChatOptions(fake));
    const bobStores = sharedStores();
    let bob = createChatService(mirror(), null, bobStores, blobs, {
      ...apiChatOptions(fake),
      fetch: bobFetch,
    });
    const carol = createChatService(mirror(), null, sharedStores(), blobs, apiChatOptions(fake));
    await alice.ensureReady(sa);
    await bob.ensureReady(sb);
    await carol.ensureReady(sc);
    const g = await alice.createGroup("Crew", [B, C]);
    await alice.sendGroupText(g.id, "hello crew");

    // Bob is on the server ACL, but his Welcome is still unread in his inbox.
    bobList = [serverGroup(g.id, g.topicId, [A, B, C], { role: "member" })];
    // Bob reloads (same browser) before ever polling his inbox.
    bob.disconnect();
    bob = createChatService(mirror(), null, bobStores, blobs, {
      ...apiChatOptions(fake),
      fetch: bobFetch,
    });
    await bob.ensureReady(sb);
    const synced = bob.listGroups().filter((x) => x.topicId === g.topicId);
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ id: g.id, name: `Group with ${A}, ${C}` });

    const opened = await bob.pollInbox();
    expect(opened).toContain(g.id);

    const inMemory = bob.listGroups().filter((x) => x.topicId === g.topicId);
    expect(inMemory).toHaveLength(1);
    expect(inMemory[0]!.id).toBe(g.id);
    // Placeholder name upgraded to the Welcome-derived name.
    expect(inMemory[0]!.name.startsWith("Group with ")).toBe(true);
    expect(inMemory[0]!.name).toContain(A);
    expect(inMemory[0]!.name).toContain(C);
    expect(inMemory[0]!.name).not.toBe(`Group ${g.topicId}`);
    expect([...inMemory[0]!.members].sort()).toEqual([A, B, C].sort());
    const saved = storedGroups(B).filter((x) => x.topicId === g.topicId);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.id).toBe(g.id);

    // The joined MLS state is attached to the existing record: decrypt + send work.
    const loaded = await bob.loadGroupThread(g.id);
    expect(loaded.map((b) => b.text)).toContain("hello crew");
    await bob.sendGroupText(g.id, "hi from bob");
    await alice.pollInbox().catch(() => undefined);
    const aliceView = await alice.loadGroupThread(g.id);
    expect(aliceView.map((b) => b.text)).toContain("hi from bob");

    // Later refreshes (sync + poll) keep it at one group.
    await bob.refreshAll();
    expect(bob.listGroups().filter((x) => x.topicId === g.topicId)).toHaveLength(1);
    expect(storedGroups(B).filter((x) => x.topicId === g.topicId)).toHaveLength(1);
  });

  it("refreshAll() alone (server sync then inbox poll) for an invited member keeps one group", async () => {
    const { createMemoryBlobStore } = await import("../src/adapters/blob-store.js");
    const fake = createFakeV1();
    localStorage.clear();
    const A = "0.0.8700";
    const B = "0.0.8800";
    const C = "0.0.8900";
    const [sa, sb, sc] = [await walletSession(A), await walletSession(B), await walletSession(C)];
    let bobList: unknown[] = [];
    const bobFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      if (req.method === "GET" && new URL(req.url).pathname === "/v1/conversations") {
        return jsonResponse({ conversations: bobList });
      }
      return fake.fetch(req);
    };
    const blobs = createMemoryBlobStore();
    const alice = createChatService(mirror(), null, sharedStores(), blobs, apiChatOptions(fake));
    const bob = createChatService(mirror(), null, sharedStores(), blobs, {
      ...apiChatOptions(fake),
      fetch: bobFetch,
    });
    const carol = createChatService(mirror(), null, sharedStores(), blobs, apiChatOptions(fake));
    await alice.ensureReady(sa);
    await bob.ensureReady(sb);
    await carol.ensureReady(sc);
    const g = await alice.createGroup("Crew", [B, C]);
    await alice.sendGroupText(g.id, "hello crew");
    bobList = [serverGroup(g.id, g.topicId, [A, B, C], { role: "member" })];

    await bob.refreshAll();
    await bob.refreshAll();
    const matches = bob.listGroups().filter((x) => x.topicId === g.topicId);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.id).toBe(g.id);
    expect(storedGroups(B).filter((x) => x.topicId === g.topicId)).toHaveLength(1);
    const loaded = await bob.loadGroupThread(g.id);
    expect(loaded.map((b) => b.text)).toContain("hello crew");
  });

  it("propagates group name on create & rename to a fresh device and never renders Group <topicId>", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.9501";
    const session = await walletSession(accountId);
    let postedGroupBody: Record<string, unknown> | null = null;
    let patchedName: string | null = null;
    let serverList: ServerConversation[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/v1/groups") {
        postedGroupBody = (await request.clone().json()) as Record<string, unknown>;
        return fake.fetch(request);
      }
      if (request.method === "PATCH" && path.startsWith("/v1/conversations/")) {
        const body = (await request.json()) as { name: string };
        patchedName = body.name;
        const convId = decodeURIComponent(path.slice("/v1/conversations/".length));
        serverList = serverList.map((c) => (c.id === convId ? { ...c, name: body.name } : c));
        return jsonResponse({ conversationId: convId, name: body.name });
      }
      if (request.method === "GET" && path === "/v1/conversations") {
        return jsonResponse({ conversations: serverList });
      }
      return fake.fetch(request);
    };

    // Device 1 creates "Founders chat" as a solo group.
    const device1 = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await device1.ensureReady(session);
    const created = await device1.createGroup("Founders chat", []);
    expect(postedGroupBody).toMatchObject({ name: "Founders chat", members: [accountId] });
    serverList = [
      serverGroup(created.id, created.topicId, [accountId], { name: "Founders chat" }),
      serverGroup("conv-unnamed-solo", "0.0.9599", [accountId], { name: null }),
    ];

    // Device 2 (fresh browser storage) sees "Founders chat" and "Untitled group", never "Group 0.0.xxxx".
    localStorage.clear();
    const device2 = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await device2.ensureReady(session);
    const d2Groups = device2.listGroups();
    expect(d2Groups.find((g) => g.id === created.id)?.name).toBe("Founders chat");
    expect(d2Groups.find((g) => g.id === "conv-unnamed-solo")?.name).toBe("Untitled group");
    for (const g of d2Groups) {
      expect(g.name).not.toBe(`Group ${g.topicId}`);
    }

    // Renaming on Device 1 propagates to Device 2 on refresh.
    await device1.renameGroup!(created.id, "Founders HQ");
    expect(patchedName).toBe("Founders HQ");
    await device2.refreshAll();
    expect(device2.listGroups().find((g) => g.id === created.id)?.name).toBe("Founders HQ");
  });

  it("replaces a legacy cached 'Group <topicId>' placeholder on reconcile", async () => {
    const fake = createFakeV1();
    const accountId = "0.0.9511";
    const session = await walletSession(accountId);
    // Seed a legacy pre-fix cached group record with "Group 0.0.1000049".
    localStorage.setItem(
      `gram-groups:${accountId}`,
      JSON.stringify([
        {
          id: "conv-legacy-49",
          name: "Group 0.0.1000049",
          topicId: "0.0.1000049",
          owner: accountId,
          members: [accountId],
          kind: "group",
        },
      ]),
    );
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET" && new URL(request.url).pathname === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            serverGroup("conv-legacy-49", "0.0.1000049", [accountId], { name: "Founders chat" }),
          ],
        });
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    expect(chat.listGroups()[0]?.name).toBe("Founders chat");
  });

  it("shows server-backed encrypted message preview for a DM with messages on a fresh device", async () => {
    const { render, screen } = await import("@testing-library/react");
    const { MemoryRouter } = await import("react-router");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { ConversationSidebar } = await import("../src/components/ConversationSidebar.js");
    const { RuntimeProvider } = await import("../src/components/RuntimeProvider.js");
    const { useSession } = await import("../src/state/session.js");

    const fake = createFakeV1();
    const selfId = "0.0.9601";
    const peerWithMsgs = "0.0.9602";
    const peerEmpty = "0.0.9603";
    const session = await walletSession(selfId);
    const lastAt = "2026-12-28T15:39:56.043Z";
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET" && new URL(request.url).pathname === "/v1/conversations") {
        return jsonResponse({
          conversations: [
            {
              id: "dm-with-msgs",
              kind: "dm",
              topicId: "0.0.1000024",
              name: null,
              role: "member",
              members: [selfId, peerWithMsgs],
              createdAt: "2026-12-28T15:39:47.916Z",
              updatedAt: lastAt,
              messageCount: 2,
              lastMessageAt: lastAt,
            },
            {
              id: "dm-empty",
              kind: "dm",
              topicId: "0.0.1000025",
              name: null,
              role: "owner",
              members: [selfId, peerEmpty],
              createdAt: "2026-12-28T16:00:00.000Z",
              updatedAt: "2026-12-28T16:00:00.000Z",
              messageCount: 0,
              lastMessageAt: null,
            },
          ],
        });
      }
      return fake.fetch(request);
    };

    const chat = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    useSession.getState().reset();
    useSession.getState().setSession(session);
    chat.onThreadActivity!((next) => useSession.getState().setThreadActivity(next));
    await chat.ensureReady(session);

    // Simulate fresh device: threads exist in sidebar, but 0 local decrypted bubbles.
    useSession.getState().setThread(peerWithMsgs, []);
    useSession.getState().setThread(peerEmpty, []);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const runtime = {
      chat,
      connector: { restore: async () => session, connect: async () => session, disconnect: async () => undefined },
      profileProviders: [],
      apiUrl: "https://api.test",
    } as unknown as import("../src/adapters/runtime.js").AppRuntime;

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/"]}>
            <ConversationSidebar />
          </MemoryRouter>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText("2 encrypted messages")).toBeTruthy();
    // The empty DM still shows "No messages yet".
    expect(screen.getByText("No messages yet")).toBeTruthy();
  });
});
