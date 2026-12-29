import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import {
  persistGroupSettings,
  readGroupSettings,
  resolveGroupDisplay,
} from "../src/lib/group-settings.js";
import { useSession } from "../src/state/session.js";
import type { ThreadActivity } from "../src/lib/chat-service.js";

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

type Conv = {
  id: string;
  kind: "dm" | "group" | "channel";
  topicId: string;
  name: string | null;
  role: "owner" | "admin" | "member";
  members: string[];
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  lastMessageAt?: string | null;
};

function conv(
  id: string,
  topicId: string,
  kind: Conv["kind"],
  members: string[],
  extra: Partial<Conv> = {},
): Conv {
  return {
    id,
    kind,
    topicId,
    name: null,
    role: "owner",
    members,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...extra,
  };
}

const services: Array<ReturnType<typeof createChatService>> = [];
afterEach(() => {
  for (const s of services.splice(0)) s.disconnect();
  localStorage.clear();
  useSession.getState().reset();
});

function setupFetch() {
  const fake = createFakeV1();
  const state = {
    list: [] as Conv[],
    holdNext: false,
    started: null as null | (() => void),
    release: null as null | (() => void),
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/v1/conversations") {
      const snapshot = state.list.map((c) => ({ ...c }));
      if (state.holdNext) {
        state.holdNext = false;
        state.started?.();
        await new Promise<void>((resolve) => {
          state.release = resolve;
        });
      }
      return jsonResponse({ conversations: snapshot });
    }
    if (request.method === "PATCH" && path.startsWith("/v1/conversations/")) {
      const body = (await request.json()) as { name: string };
      const id = decodeURIComponent(path.slice("/v1/conversations/".length));
      return jsonResponse({ conversationId: id, name: body.name });
    }
    return fake.fetch(input, init);
  };
  return { fake, state, options: { ...apiChatOptions(fake), fetch: fetchImpl } };
}

describe("conversation name and activity sync", () => {
  it("adopts server channel names and activity while keeping local channels", async () => {
    localStorage.clear();
    const A = "0.0.9701";
    localStorage.setItem(
      "gram-groups:" + A,
      JSON.stringify([
        {
          id: "chan-local",
          name: "#old",
          topicId: "0.0.97001",
          owner: A,
          members: [A],
          kind: "channel",
          serverId: "srv-1",
          channelId: "ch-1",
        },
      ]),
    );
    const { state, options } = setupFetch();
    const at = "2026-12-02T00:00:00.000Z";
    state.list = [
      conv("chan-local", "0.0.97001", "channel", [A], {
        name: "#announcements",
        messageCount: 3,
        lastMessageAt: at,
      }),
      conv("chan-remote", "0.0.97002", "channel", [A], {
        name: "general",
        messageCount: 1,
        lastMessageAt: at,
      }),
    ];
    const chat = createChatService(mirror(), null, sharedStores(), undefined, options);
    services.push(chat);
    await chat.ensureReady(await walletSession(A));

    expect(chat.listGroups().find((g) => g.id === "chan-local")).toMatchObject({
      name: "#announcements",
      kind: "channel",
      serverId: "srv-1",
      channelId: "ch-1",
    });
    expect(chat.listGroups().find((g) => g.id === "chan-remote")).toMatchObject({
      name: "#general",
      kind: "channel",
    });
    expect(chat.getThreadActivity!()).toMatchObject({
      "group:chan-local": { messageCount: 3, lastMessageAt: at },
      "group:chan-remote": { messageCount: 1, lastMessageAt: at },
    });

    state.list = [{ ...state.list[0]!, name: "#renamed", messageCount: 4 }, state.list[1]!];
    await chat.refreshAll();
    expect(chat.listGroups().find((g) => g.id === "chan-local")?.name).toBe("#renamed");
    expect(chat.getThreadActivity!()["group:chan-local"]?.messageCount).toBe(4);
    expect(
      chat
        .listGroups()
        .map((g) => g.id)
        .sort(),
    ).toEqual(["chan-local", "chan-remote"]);
  });

  it("replaces local settings when the server name changes and keeps a pending local rename until confirmed", async () => {
    localStorage.clear();
    const A = "0.0.9711";
    const { state, options } = setupFetch();
    state.list = [conv("named", "0.0.97101", "group", [A], { name: "Server one" })];
    const stores = sharedStores();
    const session = await walletSession(A);
    let chat = createChatService(mirror(), null, stores, undefined, options);
    services.push(chat);
    useSession.getState().setSession(session);
    chat.onGroups((next) => useSession.getState().setGroups(next));
    await chat.ensureReady(session);

    const display = () =>
      resolveGroupDisplay(
        chat.listGroups().find((g) => g.id === "named")!,
        useSession.getState().groupSettings["named"],
      ).name;

    await chat.renameGroup!("named", "Local two");
    useSession.getState().updateGroupSettings("named", { name: "Local two", about: "Keep this" });

    // A stale list response still has the previous server name.
    await chat.refreshAll();
    expect(chat.listGroups()[0]).toMatchObject({ name: "Local two", pendingName: "Local two" });
    expect(display()).toBe("Local two");

    // The pending rename survives a reload.
    chat.disconnect();
    chat = createChatService(mirror(), null, stores, undefined, options);
    services.push(chat);
    chat.onGroups((next) => useSession.getState().setGroups(next));
    await chat.ensureReady(session);
    expect(display()).toBe("Local two");

    state.list = [{ ...state.list[0]!, name: "Local two" }];
    await chat.refreshAll();
    expect(chat.listGroups()[0]?.pendingName).toBeUndefined();
    expect(display()).toBe("Local two");

    // An unchanged server name does not disturb local settings; a changed one replaces them.
    state.list = [{ ...state.list[0]!, name: "Remote three" }];
    await chat.refreshAll();
    expect(display()).toBe("Remote three");
    expect(readGroupSettings(A)["named"]).toMatchObject({
      name: "Remote three",
      about: "Keep this",
    });

    persistGroupSettings(A, "named", { about: "Still here" });
    await chat.refreshAll();
    expect(chat.listGroups()[0]?.name).toBe("Remote three");
  });

  it("clears thread activity on account switch and sign-out", async () => {
    localStorage.clear();
    const A = "0.0.9721";
    const B = "0.0.9722";
    const P = "0.0.9723";
    const { state, options } = setupFetch();
    state.list = [
      conv("dm-a", "0.0.97201", "dm", [A, P], {
        messageCount: 2,
        lastMessageAt: "2026-12-02T00:00:00.000Z",
      }),
    ];
    const chat = createChatService(mirror(), null, sharedStores(), undefined, options);
    services.push(chat);
    const emitted: Array<Record<string, ThreadActivity>> = [];
    chat.onThreadActivity!((next) => {
      emitted.push(next);
      useSession.getState().setThreadActivity(next);
    });

    const sa = await walletSession(A);
    const sb = await walletSession(B);
    useSession.getState().setSession(sa);
    await chat.ensureReady(sa);
    expect(chat.getThreadActivity!()[P]?.messageCount).toBe(2);

    state.list = [];
    emitted.length = 0;
    const switching = chat.ensureReady(sb);
    useSession.getState().setSession(sb);
    await switching;
    expect(emitted[0]).toEqual({});
    expect(chat.getThreadActivity!()).toEqual({});
    expect(useSession.getState().threadActivity).toEqual({});

    state.list = [conv("dm-b", "0.0.97202", "dm", [B, A], { messageCount: 5 })];
    await chat.refreshAll();
    expect(chat.getThreadActivity!()[A]?.messageCount).toBe(5);

    chat.disconnect();
    expect(chat.getThreadActivity!()).toEqual({});
    expect(emitted.at(-1)).toEqual({});
    expect(useSession.getState().threadActivity).toEqual({});
  });

  it("does not let a stale sync from account A repopulate account B's activity", async () => {
    localStorage.clear();
    const A = "0.0.9731";
    const B = "0.0.9732";
    const P = "0.0.9733";
    const { state, options } = setupFetch();
    const chat = createChatService(mirror(), null, sharedStores(), undefined, options);
    services.push(chat);
    const sa = await walletSession(A);
    const sb = await walletSession(B);
    await chat.ensureReady(sa);

    state.list = [conv("dm-a", "0.0.97301", "dm", [A, P], { messageCount: 7 })];
    const started = new Promise<void>((resolve) => {
      state.started = resolve;
    });
    state.holdNext = true;
    const stale = chat.refreshAll();
    await started;

    state.list = [conv("dm-b", "0.0.97302", "dm", [B, P], { messageCount: 1 })];
    await chat.ensureReady(sb);
    expect(chat.getThreadActivity!()[P]?.messageCount).toBe(1);

    state.release!();
    await stale;
    expect(chat.getThreadActivity!()[P]?.messageCount).toBe(1);
    expect(Object.keys(chat.getThreadActivity!())).toEqual([P]);
  });
});
