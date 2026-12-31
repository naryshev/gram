import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
import { CHAT_STATE_EVENT } from "../src/lib/chat-state-sync.js";
import { readThreadPrefs } from "../src/lib/thread-prefs.js";
import { scheduleThreadReadSync, setThreadStatePusher, useSession } from "../src/state/session.js";
import { Link, useNavigate } from "react-router";
import { ThreadReadTracker } from "../src/components/ThreadReadTracker.js";
import { setReadSyncRetry } from "../src/lib/chat-state-sync.js";
import { hasQueuedReadSync } from "../src/lib/read-sync.js";
import type { ChatBubble } from "../src/lib/chat-service.js";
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

const KEY = "group:" + GROUP_ID;

function message(sequence: number, text = "Message " + sequence): ChatBubble {
  return {
    id: "m" + sequence,
    from: PEER,
    text,
    sequence,
    consensusTimestamp: String(1790000000 + sequence) + ".000000000",
  };
}

function Controls() {
  const navigate = useNavigate();
  return (
    <>
      <Link to={"/groups/" + GROUP_ID}>Open group</Link>
      <button type="button" onClick={() => navigate("/chats")}>
        Back to chats
      </button>
    </>
  );
}
describe("cross-device read state", () => {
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
    setReadSyncRetry(null);
    setThreadStatePusher(null);
    useSession.getState().setGroups([]);
    useSession.getState().setSession(null);
    vi.unstubAllGlobals();
  });

  function useDevice(device: "a" | "b") {
    active = device;
  }

  async function fixture() {
    const fake = createFakeV1();
    const threads = new Map<string, ThreadRow>();
    const listeners: Array<() => void> = [];
    const patches: Array<{ threadKey: string; patch: Partial<ThreadRow> }> = [];
    // Existing server row: its older read state must not overwrite a newly read chat.
    threads.set(KEY, {
      threadKey: KEY,
      hidden: false,
      clearedUpToSeq: 0,
      markedUnread: false,
      readUpTo: null,
      muted: null,
      updatedAt: "2026-12-31T00:00:00.000Z",
    });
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
        patches.push({ threadKey, patch });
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

    async function startDevice(
      device: "a" | "b",
      session: Awaited<ReturnType<typeof walletSession>>,
    ) {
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
      setThreadStatePusher((threadKey, patch) => chat.syncThreadState?.(threadKey, patch));
      setReadSyncRetry((accountId) => {
        for (const [threadKey, pref] of Object.entries(readThreadPrefs(accountId))) {
          if (pref.readPending !== undefined && !hasQueuedReadSync(accountId, threadKey)) {
            scheduleThreadReadSync(accountId, threadKey);
          }
        }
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

    const deviceA = await startDevice("a", sessionA);
    const deviceB = await startDevice("b", sessionB);
    useDevice("a");
    return { deviceA, deviceB, threads, listeners, patches, startDevice, sessionA, sessionB };
  }

  function showSidebar(chat: ChatService) {
    return render(
      <RuntimeProvider runtime={{ chat } as unknown as AppRuntime}>
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter initialEntries={["/chats"]}>
            <ThreadReadTracker />
            <Controls />
            <ConversationSidebar />
          </MemoryRouter>
        </QueryClientProvider>
      </RuntimeProvider>,
    );
  }

  function badge(): string {
    const row = screen.getByRole("link", { name: GROUP_NAME });
    return row.querySelector(".unread-badge")?.textContent ?? "";
  }

  async function open(view: ReturnType<typeof showSidebar>) {
    fireEvent.click(view.getByRole("link", { name: "Open group" }));
    await waitFor(() => expect(readThreadPrefs(ACCOUNT)[KEY]?.readUpTo).toBeDefined());
  }

  function back() {
    fireEvent.click(screen.getByRole("button", { name: "Back to chats" }));
  }

  it("clears the badge and manual unread immediately when opening a chat, and debounces the write", async () => {
    const f = await fixture();
    useDevice("a");
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession
      .getState()
      .setThread(KEY, [message(3), { from: ACCOUNT, text: "Mine", sequence: 4 }, message(7)]);
    useSession.getState().setThreadMarkedUnread(KEY, true);
    await waitFor(() => expect(f.threads.get(KEY)?.markedUnread).toBe(true));

    const view = showSidebar(f.deviceA.chat);
    await screen.findByText(GROUP_NAME);
    expect(badge()).toBe("2");
    const before = f.patches.length;

    await open(view);
    expect(useSession.getState().threadPrefs[KEY]).toMatchObject({
      readUpTo: 7,
      markedUnread: false,
    });
    back();
    expect(badge()).toBe("");
    expect(f.patches.length).toBe(before);

    await waitFor(() =>
      expect(f.threads.get(KEY)).toMatchObject({ readUpTo: 7, markedUnread: false }),
    );
    expect(f.patches.slice(before)).toEqual([
      { threadKey: KEY, patch: { markedUnread: false, readUpTo: 7 } },
    ]);
  });

  it("keeps messages read when they arrive while the chat is open, and badges messages received after leaving", async () => {
    const f = await fixture();
    useDevice("a");
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession.getState().setThread(KEY, [message(2)]);
    const view = showSidebar(f.deviceA.chat);
    await screen.findByText(GROUP_NAME);
    await open(view);

    act(() => {
      useSession.getState().appendMessage(KEY, message(5));
      useSession.getState().mergeThread(KEY, [message(8)]);
    });
    await waitFor(() => expect(readThreadPrefs(ACCOUNT)[KEY]?.readUpTo).toBe(8));
    await waitFor(() => expect(f.threads.get(KEY)?.readUpTo).toBe(8));
    expect(f.patches.filter((p) => p.patch.readUpTo !== undefined)).toHaveLength(1);

    back();
    await waitFor(() => expect(badge()).toBe(""));

    // A stale local list never moves the read marker backwards.
    act(() => {
      useSession.getState().setThread(KEY, [message(2)]);
      useSession.getState().openThread(KEY);
    });
    expect(readThreadPrefs(ACCOUNT)[KEY]?.readUpTo).toBe(8);

    act(() => {
      useSession.getState().setThread(KEY, [message(2), message(5), message(8), message(9)]);
    });
    await waitFor(() => expect(badge()).toBe("1"));
  });

  it("clears the badge live on a second device and keeps it cleared after reloading", async () => {
    const f = await fixture();
    // B starts by viewing the unread row.
    useDevice("b");
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession.getState().setThread(KEY, [message(4), message(6)]);
    showSidebar(f.deviceB.chat);
    await screen.findByText(GROUP_NAME);
    expect(badge()).toBe("2");
    cleanup();

    useDevice("a");
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession.getState().setThread(KEY, [message(4), message(6)]);
    const viewA = showSidebar(f.deviceA.chat);
    await open(viewA);
    cleanup();

    // Keep A active until its debounced write has reached the server.
    await waitFor(() => expect(f.threads.get(KEY)?.readUpTo).toBe(6));

    useDevice("b");
    useSession.getState().setSession({
      accountId: ACCOUNT,
      network: "mainnet",
      walletName: "HashPack",
      signMessage: async () => ({ signatureMapB64url: "sig" }),
      executeTransaction: async () => ({ transactionId: "tx" }),
      disconnect: async () => undefined,
    } as never);
    f.deviceB.chat.onGroups((next) => useSession.getState().setGroups(next));
    useSession.setState({ threadPrefs: readThreadPrefs(ACCOUNT) });
    useSession.getState().setThread(KEY, [message(4), message(6)]);
    showSidebar(f.deviceB.chat);
    await screen.findByText(GROUP_NAME);
    expect(badge()).toBe("2");

    f.deviceB.socket().emit({ type: "chat_state", scope: "threads" });
    await waitFor(() => expect(badge()).toBe(""));
    cleanup();

    f.deviceB.chat.disconnect();
    const reloaded = await f.startDevice("b", f.sessionB);
    useSession.getState().setThread(KEY, [message(4), message(6)]);
    showSidebar(reloaded.chat);
    await screen.findByText(GROUP_NAME);
    expect(readThreadPrefs(ACCOUNT)[KEY]?.readUpTo).toBe(6);
    expect(badge()).toBe("");
  });
});
