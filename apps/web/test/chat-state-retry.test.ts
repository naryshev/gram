import { waitFor } from "@testing-library/react";
import { readThreadPrefs, updateThreadPrefs } from "../src/lib/thread-prefs.js";
import { CHAT_CLEAR_RESTORED_EVENT, type ChatClearRestore } from "../src/lib/chat-state-retry.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

const ACCOUNT = "0.0.9690555";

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

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readyState = 0;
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
  send() {}
  close() {
    this.readyState = 3;
  }
  emit(data: unknown) {
    for (const l of this.listeners.message ?? []) l({ data: JSON.stringify(data) });
  }
}

describe("chat-state retry and rollback", () => {
  let chat: ChatService | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    FakeSocket.sockets = [];
    vi.stubGlobal("WebSocket", FakeSocket);
  });

  afterEach(() => {
    chat?.disconnect();
    chat = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function start() {
    const fake = createFakeV1();
    const h = {
      gets: [] as { token: string | null; at: number }[],
      patches: [] as { token: string | null; body: Record<string, unknown> }[],
      refreshes: 0,
      challenges: 0,
      getOverride: null as
        null | ((request: Request) => Promise<Response | null> | Response | null),
      patchStatus: 0,
      refreshFail: false,
      refreshGate: null as Promise<void> | null,
      server: [] as Record<string, unknown>[],
    };
    const error = (status: number, headers: Record<string, string> = {}) =>
      Response.json(
        {
          error: {
            code:
              status === 401 ? "UNAUTHORIZED" : status === 429 ? "RATE_LIMITED" : "INVALID_REQUEST",
            message: "test failure",
          },
        },
        { status, headers },
      );
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const token = request.headers.get("authorization");
      if (path === "/v1/auth/refresh") {
        h.refreshes += 1;
        if (h.refreshGate) await h.refreshGate;
        if (h.refreshFail) return error(401);
        return fake.fetch(request);
      }
      if (path === "/v1/auth/challenge") {
        h.challenges += 1;
        if (h.refreshFail) return error(401);
      }
      if (path === "/v1/me/chat-state" && request.method === "GET") {
        h.gets.push({ token, at: Date.now() });
        const override = h.getOverride ? await h.getOverride(request) : null;
        if (override) return override;
        return Response.json({ threads: h.server, settings: {}, readReceipts: true });
      }
      if (path.startsWith("/v1/me/chat-state/threads/") && request.method === "PATCH") {
        const patch = (await request.json()) as Record<string, unknown>;
        h.patches.push({ token, body: patch });
        if (h.patchStatus && patch.clearedUpToSeq) return error(h.patchStatus);
        const threadKey = decodeURIComponent(path.slice("/v1/me/chat-state/threads/".length));
        const previous = h.server.find((row) => row.threadKey === threadKey);
        const row = {
          threadKey,
          hidden: false,
          clearedUpToSeq: 0,
          markedUnread: false,
          readUpTo: null,
          muted: null,
          ...previous,
          ...patch,
          updatedAt: "2026-12-31T00:00:00.000Z",
        };
        h.server = [...h.server.filter((item) => item.threadKey !== threadKey), row];
        return Response.json(row);
      }
      if (path === "/v1/me/settings" && request.method === "PATCH") {
        return Response.json(await request.json());
      }
      return fake.fetch(request);
    };
    const wallet = await walletSession(ACCOUNT);
    const service = createChatService(mirror(), null, sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    chat = service;
    await service.ensureReady(wallet);
    await service.refreshAll();
    await new Promise((resolve) => setTimeout(resolve, 30));
    h.gets.length = 0;
    h.patches.length = 0;
    h.refreshes = 0;
    h.challenges = 0;
    const emit = (count = 1) => {
      const socket = FakeSocket.sockets.at(-1)!;
      for (let i = 0; i < count; i++) socket.emit({ type: "chat_state", scope: "threads" });
    };
    const open = () => {
      const socket = FakeSocket.sockets.at(-1)!;
      for (const listener of socket.listeners.open ?? []) listener();
    };
    return { h, service, error, emit, open };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it("refreshes once after a 401 and retries only with the new token", async () => {
    const { h, service, error, emit, open } = await start();
    await service.syncChatState!();
    const dead = h.gets[0]!.token;
    h.gets.length = 0;
    let release!: () => void;
    h.refreshGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.getOverride = (request) =>
      request.headers.get("authorization") === dead ? error(401) : null;

    const first = service.syncChatState!();
    await waitFor(() => expect(h.refreshes).toBe(1));
    emit(5);
    open();
    void service.syncChatState!();
    void service.syncThreadState!("group:grpLive1", { muted: true });
    await settle();
    expect(h.refreshes).toBe(1);
    expect(h.gets.map((item) => item.token)).toEqual([dead]);
    release();
    await first;
    await settle();

    expect(h.refreshes).toBe(1);
    expect(h.gets.filter((item) => item.token === dead)).toHaveLength(1);
    expect(h.gets.length).toBeGreaterThan(1);
    for (const item of h.gets.slice(1)) expect(item.token).not.toBe(dead);
  });

  it("stops chat-state syncing when the session refresh fails", async () => {
    const { h, service, error, emit, open } = await start();
    h.refreshFail = true;
    h.getOverride = () => error(401);
    await service.syncChatState!();
    await settle();
    expect(h.gets).toHaveLength(1);
    expect(h.refreshes).toBe(1);

    emit(10);
    open();
    await Promise.all([service.syncChatState!(), service.syncChatState!()]);
    await service.syncThreadState!("group:grpLive1", { muted: true });
    await settle();
    expect(h.gets).toHaveLength(1);
    expect(h.patches).toHaveLength(0);
    expect(h.refreshes).toBe(1);
  });

  it.each([
    ["seconds", "5", 5000],
    ["missing", null, 1000],
  ] as const)("backs off after 429 with %s Retry-After", async (_name, retryAfter, minimum) => {
    const { h, service, error, emit, open } = await start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    let limited = true;
    h.getOverride = () =>
      limited ? error(429, retryAfter ? { "Retry-After": retryAfter } : {}) : null;
    const started = Date.now();
    await service.syncChatState!();
    expect(h.gets).toHaveLength(1);

    emit(10);
    open();
    await Promise.all([service.syncChatState!(), service.syncChatState!()]);
    await vi.advanceTimersByTimeAsync(minimum - 1);
    expect(h.gets).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.gets).toHaveLength(2);
    expect(h.gets[1]!.at - started).toBeGreaterThanOrEqual(minimum);

    // Repeated 429 responses increase the exponential delay.
    const secondDelay = retryAfter ? 5000 : 2000;
    await vi.advanceTimersByTimeAsync(h.gets[1]!.at + secondDelay - 1 - Date.now());
    expect(h.gets).toHaveLength(2);
    limited = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.gets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.gets).toHaveLength(3);
  });

  it("deduplicates concurrent sync triggers into one request", async () => {
    const { h, service, open } = await start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.getOverride = async () => {
      await gate;
      return null;
    };
    const calls = [service.syncChatState!(), service.syncChatState!()];
    open();
    calls.push(service.syncChatState!());
    await waitFor(() => expect(h.gets).toHaveLength(1));
    calls.push(service.syncChatState!(), service.syncChatState!());
    release();
    await Promise.all(calls);
    await settle();
    expect(h.gets).toHaveLength(1);
  });

  it("queues at most one follow-up for changes received during a request", async () => {
    const { h, service, emit } = await start();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.getOverride = async () => {
      await gate;
      return null;
    };
    const first = service.syncChatState!();
    await waitFor(() => expect(h.gets).toHaveLength(1));
    emit(8);
    release();
    await first;
    await settle();
    expect(h.gets).toHaveLength(2);
  });

  it("rolls back a rejected clear and refetches server state", async () => {
    const { h, service } = await start();
    const key = "group:grpLive1";
    const messages = [
      { id: "m1", sequence: 1, text: "first" },
      { id: "m2", sequence: 2, text: "second" },
    ] as never as Parameters<NonNullable<ChatService["prepareClearChat"]>>[1];
    localStorage.setItem("gram-bubbles:" + ACCOUNT, JSON.stringify({ [key]: messages }));
    service.prepareClearChat!(key, messages);
    localStorage.setItem("gram-bubbles:" + ACCOUNT, JSON.stringify({}));
    updateThreadPrefs(ACCOUNT, key, { clearedUpToSeq: 2 });
    const restored: unknown[] = [];
    const listener = (event: Event) =>
      restored.push((event as CustomEvent<ChatClearRestore>).detail);
    window.addEventListener(CHAT_CLEAR_RESTORED_EVENT, listener);
    try {
      h.patchStatus = 400;
      await expect(service.syncThreadState!(key, { clearedUpToSeq: 2 })).resolves.toBe(false);
      await waitFor(() => expect(h.gets).toHaveLength(1));
      expect(readThreadPrefs(ACCOUNT)[key]?.clearedUpToSeq ?? 0).toBe(0);
      expect(service.cachedThreadBubbles()[key]?.map((bubble) => bubble.id)).toEqual(["m1", "m2"]);
      expect(restored).toHaveLength(1);
    } finally {
      window.removeEventListener(CHAT_CLEAR_RESTORED_EVENT, listener);
    }
  });

  it("rolls back a rejected clear uploaded by the first sync", async () => {
    const { h, service } = await start();
    const key = "group:grpLive1";
    localStorage.removeItem("gram-chat-state-synced:" + ACCOUNT);
    updateThreadPrefs(ACCOUNT, key, { clearedUpToSeq: 99 });
    h.patchStatus = 400;
    await service.syncChatState!();
    expect(h.patches).toHaveLength(1);
    expect(readThreadPrefs(ACCOUNT)[key]?.clearedUpToSeq ?? 0).toBe(0);
    expect(h.gets).toHaveLength(2);
  });
});
