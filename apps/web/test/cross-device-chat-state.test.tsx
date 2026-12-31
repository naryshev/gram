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
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { CHAT_STATE_EVENT, dropClearedBubbles } from "../src/lib/chat-state-sync.js";
import { readThreadPrefs } from "../src/lib/thread-prefs.js";
import { setThreadStatePusher, useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

const ACCOUNT = "0.0.9690555";
const PEER = "0.0.9690556";
const GROUP_ID = "grpLive1";
const GROUP_NAME = "Weekend plans";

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

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

type ThreadRow = {
  threadKey: string;
  hidden: boolean;
  clearedUpToSeq: number;
  markedUnread: boolean;
  readUpTo: number | null;
  muted: boolean | null;
  updatedAt: string;
};

describe("cross-device chat-list state", () => {
  const services: ChatService[] = [];
  const stores = { a: memoryStorage(), b: memoryStorage() };
  let active: "a" | "b" = "a";

  beforeEach(() => {
    stores.a = memoryStorage();
    stores.b = memoryStorage();
    active = "a";
    vi.stubGlobal("localStorage", {
      get length() {
        return stores[active].length;
      },
      clear() {
        stores[active].clear();
      },
      getItem(key: string) {
        return stores[active].getItem(key);
      },
      key(index: number) {
        return stores[active].key(index);
      },
      removeItem(key: string) {
        stores[active].removeItem(key);
      },
      setItem(key: string, value: string) {
        stores[active].setItem(key, value);
      },
    });
    FakeSocket.sockets = [];
    vi.stubGlobal("WebSocket", FakeSocket);
  });

  afterEach(() => {
    cleanup();
    for (const chat of services.splice(0)) chat.disconnect();
    setThreadStatePusher(null);
    useSession.getState().setGroups([]);
    useSession.getState().setSession(null);
    vi.unstubAllGlobals();
  });

  function useDevice(device: "a" | "b") {
    active = device;
  }

  it("hides a group deleted on device A from device B live and after B reloads", async () => {
    const fake = createFakeV1();
    const threads = new Map<string, ThreadRow>();
    const listeners: Array<() => void> = [];
    const sessionA = await walletSession(ACCOUNT);
    const sessionB = await walletSession(ACCOUNT);

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/v1/conversations") {
        return Response.json({
          conversations: [
            {
              id: GROUP_ID,
              kind: "group",
              topicId: "0.0.9401",
              name: GROUP_NAME,
              role: "member",
              members: [ACCOUNT, PEER],
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-02T00:00:00.000Z",
              serverId: null,
            },
          ],
        });
      }
      if (request.method === "GET" && path === "/v1/servers") {
        return Response.json({ servers: [] });
      }
      if (request.method === "GET" && path === "/v1/me/chat-state") {
        return Response.json({
          threads: [...threads.values()],
          settings: {},
          readReceipts: true,
        });
      }
      if (request.method === "PATCH" && path.startsWith("/v1/me/chat-state/threads/")) {
        const threadKey = decodeURIComponent(path.slice("/v1/me/chat-state/threads/".length));
        const patch = (await request.json()) as Partial<ThreadRow>;
        const previous = threads.get(threadKey);
        const next: ThreadRow = {
          threadKey,
          hidden: patch.hidden ?? previous?.hidden ?? false,
          clearedUpToSeq: Math.max(previous?.clearedUpToSeq ?? 0, patch.clearedUpToSeq ?? 0),
          markedUnread: patch.markedUnread ?? previous?.markedUnread ?? false,
          readUpTo: patch.readUpTo !== undefined ? patch.readUpTo : (previous?.readUpTo ?? null),
          muted: patch.muted !== undefined ? patch.muted : (previous?.muted ?? null),
          updatedAt: "2026-12-31T00:00:00.000Z",
        };
        threads.set(threadKey, next);
        for (const notify of listeners) notify();
        return Response.json(next);
      }
      if (request.method === "PATCH" && path === "/v1/me/settings") {
        return Response.json(await request.json());
      }
      return fake.fetch(request);
    };

    async function startDevice(device: "a" | "b", session: Awaited<ReturnType<typeof walletSession>>) {
      useDevice(device);
      const chat = createChatService(mirror(), null, sharedStores(), undefined, {
        ...apiChatOptions(fake),
        fetch: fetchImpl,
      });
      services.push(chat);
      useSession.getState().setSession({
        accountId: ACCOUNT,
        network: "mainnet",
        walletName: "HashPack",
        signMessage: async () => ({ signatureMapB64url: "sig" }),
        executeTransaction: async () => ({ transactionId: "tx" }),
        disconnect: async () => undefined,
      } as never);
      chat.onGroups((next) => useSession.getState().setGroups(next));
      setThreadStatePusher((threadKey, patch) => {
        void chat.syncThreadState?.(threadKey, patch);
      });
      const apply = () => {
        const accountId = useSession.getState().session?.accountId;
        if (!accountId) return;
        useSession.setState({ threadPrefs: readThreadPrefs(accountId) });
      };
      window.addEventListener(CHAT_STATE_EVENT, apply);
      await chat.ensureReady(session);
      await chat.refreshAll();
      useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
      return { chat, socket: () => FakeSocket.sockets.at(-1)!, apply };
    }

    function showSidebar(chat: ChatService) {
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

    const deviceA = await startDevice("a", sessionA);
    const socketCountAfterA = FakeSocket.sockets.length;
    const deviceB = await startDevice("b", sessionB);
    expect(FakeSocket.sockets.length).toBeGreaterThan(socketCountAfterA);

    listeners.push(() => {
      useDevice("b");
      deviceB.socket().emit({ type: "chat_state", scope: "threads" });
    });

    useDevice("b");
    showSidebar(deviceB.chat);
    expect(await screen.findByText(GROUP_NAME)).toBeTruthy();
    cleanup();

    useDevice("a");
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession.getState().deleteThread("group:" + GROUP_ID);
    await waitFor(() => {
      expect(threads.get("group:" + GROUP_ID)?.hidden).toBe(true);
    });

    useDevice("b");
    await waitFor(() => {
      expect(readThreadPrefs(ACCOUNT)["group:" + GROUP_ID]?.deleted).toBe(true);
    });
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT), groups: useSession.getState().groups });
    showSidebar(deviceB.chat);
    await waitFor(() => {
      expect(screen.queryByText(GROUP_NAME)).toBeNull();
    });
    cleanup();

    deviceB.chat.disconnect();
    const reloaded = await startDevice("b", sessionB);
    expect(readThreadPrefs(ACCOUNT)["group:" + GROUP_ID]?.deleted).toBe(true);
    showSidebar(reloaded.chat);
    await waitFor(() => {
      expect(screen.queryByText(GROUP_NAME)).toBeNull();
    });
    void dropClearedBubbles;
    void deviceA;
  });
});
