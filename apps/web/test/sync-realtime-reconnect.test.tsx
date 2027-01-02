import { createChatService } from "../src/lib/chat-service.js";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createTopicSync } from "../src/lib/ws-sync.js";
import {
  inflightSyncTimingCount,
  markSyncEnd,
  markSyncStart,
  resetSyncTimingsForTests,
  syncLatencyStats,
} from "../src/lib/sync-timing.js";
import { useSession } from "../src/state/session.js";
import { chatMethodStubs } from "./chat-stubs.js";

class MockSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event?: { data?: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }

  emit(type: string, event?: { data?: string }): void {
    if (type === "open") this.readyState = MockSocket.OPEN;
    if (type === "close") this.readyState = MockSocket.CLOSED;
    for (const listener of this.listeners[type] ?? []) listener(event);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === MockSocket.CLOSED) return;
    this.readyState = MockSocket.CLOSED;
    this.emit("close");
  }
}

function makeGroupOrChannelRuntime(kind: "group" | "channel") {
  let loads = 0;
  const realtimeListeners = new Set<() => void>();
  const group = {
    id: "group-rt",
    name: kind === "group" ? "Realtime Crew" : "#realtime",
    topicId: "0.0.8050",
    owner: "0.0.1234",
    members: ["0.0.1234", "0.0.2000"],
    kind,
    serverId: kind === "channel" ? "server-rt" : undefined,
    channelId: kind === "channel" ? "channel-rt" : undefined,
  };
  const server = {
    id: "server-rt",
    name: "Realtime Hangout",
    owner: "0.0.1234",
    admins: ["0.0.1234"],
    members: ["0.0.1234"],
    pending: [],
    channels: [{ id: "channel-rt", name: "realtime", groupId: "group-rt" }],
  };
  const runtime = {
    projectId: "test",
    directoryTopic: "0.0.77",
    apiUrl: null,
    blobEndpoint: null,
    connector: {
      async connect() {
        throw new Error("unused");
      },
      async restore() {
        return null;
      },
    },
    mirror: {
      async getAccount(accountId: string) {
        return {
          accountId,
          tinybars: 1n,
          hbar: "0",
          keyType: "ED25519" as const,
          keyHex: "11".repeat(32),
        };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    },
    blobs: {
      configured: false,
      async uploadAttachment() {
        throw new Error("no blob store");
      },
      async downloadAttachment() {
        throw new Error("no blob store");
      },
    },
    chat: {
      ...chatMethodStubs(),
      async ensureReady() {},
      async openPeer() {
        return { topicId: null, status: "" };
      },
      async loadThread() {
        return [];
      },
      async sendText() {},
      async sendHbar(_peer: string, tinybars: bigint) {
        return { transactionId: "0.0.1@1.0", tinybars };
      },
      async announcePayment() {},
      async pollInbox() {
        return [];
      },
      async listDevices() {
        return [];
      },
      async revokeDevice() {},
      listGroups() {
        return [group];
      },
      listServers() {
        return kind === "channel" ? [server] : [];
      },
      async loadGroupThread() {
        loads += 1;
        if (loads === 1) return [];
        return [
          {
            id: "rt-msg-1",
            from: "0.0.2000",
            text: "Instant group message",
            consensusTimestamp: "1700000001.000000000",
            sequence: 1,
          },
        ];
      },
      onRealtime(listener: () => void) {
        realtimeListeners.add(listener);
        return () => {
          realtimeListeners.delete(listener);
        };
      },
    },
    profileProviders: [],
  } as unknown as AppRuntime;
  return {
    runtime,
    getLoads: () => loads,
    getListenerCount: () => realtimeListeners.size,
    emitRealtime: () => {
      for (const l of realtimeListeners) l();
    },
  };
}

describe("sync realtime reconnect & latency hardening", () => {
  beforeEach(() => {
    localStorage.clear();
    resetSyncTimingsForTests();
    useSession.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ignores stale wsTicket resolutions when start() is called again before ticket resolves", async () => {
    const sockets: MockSocket[] = [];
    class TrackedSocket extends MockSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const resolvers: Array<(value: { ticket: string; expires: string }) => void> = [];
    const onOpen = vi.fn();
    const sync = createTopicSync({
      client: {
        wsTicket() {
          return new Promise((resolve) => {
            resolvers.push(resolve);
          });
        },
        wsUrl(ticket: string) {
          return `wss://gram.test/v1/ws?ticket=${ticket}`;
        },
      } as never,
      onEvent: () => {},
      onOpen,
      WebSocketImpl: TrackedSocket as unknown as typeof WebSocket,
    });

    sync.start(["0.0.100"]);
    sync.start(["0.0.200"]);
    expect(resolvers).toHaveLength(2);

    // Resolve the SECOND ticket first, then the STALE first ticket.
    resolvers[1]!({ ticket: "fresh-2", expires: "2099-01-01T00:00:00Z" });
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("fresh-2");

    resolvers[0]!({ ticket: "stale-1", expires: "2099-01-01T00:00:00Z" });
    await Promise.resolve();
    await Promise.resolve();
    // Stale ticket must NOT open a second socket or overwrite the fresh one.
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("fresh-2");
    sync.stop();
  });

  it("drops message frames from a stale or stopped socket", async () => {
    const sockets: MockSocket[] = [];
    class TrackedSocket extends MockSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const onEvent = vi.fn();
    const sync = createTopicSync({
      client: {
        async wsTicket() {
          return { ticket: `t-${sockets.length + 1}`, expires: "2099-01-01T00:00:00Z" };
        },
        wsUrl(ticket: string) {
          return `wss://gram.test/v1/ws?ticket=${ticket}`;
        },
      } as never,
      onEvent,
      WebSocketImpl: TrackedSocket as unknown as typeof WebSocket,
    });

    sync.start(["0.0.100"]);
    await Promise.resolve();
    await Promise.resolve();
    const first = sockets[0]!;
    first.emit("open");

    // Replace with a second socket via start().
    sync.start(["0.0.100"]);
    await Promise.resolve();
    await Promise.resolve();
    const second = sockets[1]!;
    second.emit("open");

    const frame = JSON.stringify({
      type: "msg",
      topicId: "0.0.100",
      firstSeq: 1,
      lastSeq: 1,
      consensusTimestamp: "1700000000.000000000",
      payload: "AQID",
    });

    // Late frame on stale socket must be ignored.
    first.emit("message", { data: frame });
    expect(onEvent).toHaveBeenCalledTimes(0);

    // Frame on active socket is delivered.
    second.emit("message", { data: frame });
    expect(onEvent).toHaveBeenCalledTimes(1);

    // After stop(), frames on the stopped socket must also be ignored.
    sync.stop();
    second.emit("message", { data: frame });
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("reconnects immediately on window online and visibilitychange without waiting for backoff", async () => {
    vi.useFakeTimers();
    const sockets: MockSocket[] = [];
    class TrackedSocket extends MockSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    let ticketCalls = 0;
    const onOpen = vi.fn();
    const sync = createTopicSync({
      client: {
        async wsTicket() {
          ticketCalls += 1;
          return { ticket: `t-${ticketCalls}`, expires: "2099-01-01T00:00:00Z" };
        },
        wsUrl(ticket: string) {
          return `wss://gram.test/v1/ws?ticket=${ticket}`;
        },
      } as never,
      onEvent: () => {},
      onOpen,
      WebSocketImpl: TrackedSocket as unknown as typeof WebSocket,
    });

    sync.start(["0.0.100"]);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    sockets[0]!.emit("open");
    expect(onOpen).toHaveBeenCalledTimes(1);

    // Drop the socket; backoff timer is scheduled (500ms).
    sockets[0]!.close();
    expect(sockets).toHaveLength(1);

    // Dispatch online BEFORE the 500ms backoff elapses -> reconnects immediately!
    window.dispatchEvent(new Event("online"));
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(2);
    sockets[1]!.emit("open");
    expect(onOpen).toHaveBeenCalledTimes(2);

    // Drop again and trigger visibilitychange to visible -> reconnects immediately!
    sockets[1]!.close();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(3);

    // After stop(), online/visibilitychange must NOT reconnect.
    sync.stop();
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(3);
  });

  it("delivers group messages immediately on realtime event without waiting for 4s poll timer", async () => {
    vi.useFakeTimers();
    const { runtime, emitRealtime, getLoads, getListenerCount } = makeGroupOrChannelRuntime("group");
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/groups/group-rt"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Flush initial mount tick only (0ms elapsed, nowhere near 4000ms poll).
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLoads()).toBe(1);
    expect(getListenerCount()).toBeGreaterThan(0);

    // Emit realtime event — group thread must update immediately at t=0ms!
    await act(async () => {
      emitRealtime();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLoads()).toBe(2);
    expect(screen.getByText("Instant group message")).toBeTruthy();

    unmount();
    expect(getListenerCount()).toBe(0);
  });

  it("delivers server channel messages immediately on realtime event without waiting for 4s poll timer", async () => {
    vi.useFakeTimers();
    const { runtime, emitRealtime, getLoads, getListenerCount } = makeGroupOrChannelRuntime("channel");
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/servers/server-rt/channel-rt"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLoads()).toBe(1);
    expect(getListenerCount()).toBeGreaterThan(0);

    await act(async () => {
      emitRealtime();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getLoads()).toBe(2);
    expect(screen.getByText("Instant group message")).toBeTruthy();

    unmount();
    expect(getListenerCount()).toBe(0);
  });

  it("measures send-to-render and ws-to-render latency stats cleanly", () => {
    let fakeNow = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow);

    const durations = [12, 18, 25, 30, 42, 55, 80, 120, 150, 210];
    durations.forEach((d, idx) => {
      markSyncStart("ws-to-render", `topic-${idx}`);
      fakeNow += d;
      const recorded = markSyncEnd("ws-to-render", `topic-${idx}`);
      expect(recorded).toBe(d);
    });

    const stats = syncLatencyStats("ws-to-render");
    expect(stats.count).toBe(10);
    expect(stats.p50Ms).toBe(42);
    expect(stats.p95Ms).toBe(210);
    expect(stats.maxMs).toBe(210);
    // Completing an unknown key returns null without polluting stats.
    expect(markSyncEnd("ws-to-render", "missing")).toBeNull();
    expect(syncLatencyStats("ws-to-render").count).toBe(10);
  });

  it("notifies realtime listeners immediately when chat-service WebSocket opens or reconnects", async () => {
    const sockets: MockSocket[] = [];
    class GlobalMockSocket extends MockSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", GlobalMockSocket);
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const key = PrivateKey.generateED25519();
    const keyHex = key.publicKey.toStringRaw();
    const fake = createFakeV1();
    const mirror = {
      async getAccount(accountId: string) {
        return { accountId, tinybars: 1n, hbar: "0", keyType: "ED25519" as const, keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };
    const map = new Map<string, KeyStore>();
    const stores = (name: string) => {
      const existing = map.get(name);
      if (existing) return existing;
      const created = memoryKeyStore();
      map.set(name, created);
      return created;
    };
    const chat = createChatService(mirror, null, stores, undefined, apiChatOptions(fake));
    const session = createMemorySession({
      accountId: "0.0.1234",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
    });
    await chat.ensureReady(session, { explicitDeviceLink: true });
    // Wait for wsTicket() to resolve and construct the WebSocket.
    await new Promise((r) => setTimeout(r, 20));
    expect(sockets.length).toBeGreaterThanOrEqual(1);

    let realtimeCount = 0;
    const off = chat.onRealtime(() => {
      realtimeCount += 1;
    });
    // Simulate WS open (e.g., reconnect after offline).
    sockets[sockets.length - 1]!.emit("open");
    expect(realtimeCount).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(syncLatencyStats("ws-reconnect-backfill").count).toBeGreaterThanOrEqual(1);

    off();
  });

  it("N1: skips online/visibility reconnect while a ticket request is already in flight and preserves backoff", async () => {
    vi.useFakeTimers();
    let resolveTicket: (v: { ticket: string; expiresInSeconds: number }) => void = () => {};
    let ticketCalls = 0;
    const sockets: MockSocket[] = [];
    class TrackedSocket extends MockSocket {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }
    const client = {
      wsTicket: vi.fn(async () => {
        ticketCalls += 1;
        if (ticketCalls === 1) throw new Error("fail once to bump backoff");
        return await new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          resolveTicket = resolve;
        });
      }),
      wsUrl: (ticket: string) => `wss://example.invalid/v1/ws?ticket=${ticket}`,
    } as unknown as Parameters<typeof createTopicSync>[0]["client"];

    const sync = createTopicSync({
      client,
      onEvent: () => {},
      WebSocketImpl: TrackedSocket as unknown as typeof WebSocket,
    });
    sync.start(["0.0.1"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ticketCalls).toBe(1);

    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ticketCalls).toBe(2);

    window.dispatchEvent(new Event("online"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(ticketCalls).toBe(2);

    resolveTicket({ ticket: "t2", expiresInSeconds: 60 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(1);
    sockets[0]!.emit("close");
    await vi.advanceTimersByTimeAsync(600);
    expect(ticketCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(ticketCalls).toBe(3);

    sync.stop();
    vi.useRealTimers();
  });

  it("N2: bounds the inflight sync-timing map so unopened topics cannot grow memory unbounded", () => {
    resetSyncTimingsForTests();
    for (let i = 0; i < 650; i += 1) {
      markSyncStart("ws-to-render", `0.0.${i}`);
    }
    expect(inflightSyncTimingCount()).toBeLessThanOrEqual(500);
    expect(markSyncEnd("ws-to-render", "0.0.0")).toBeNull();
    expect(markSyncEnd("ws-to-render", "0.0.649")).not.toBeNull();
  });
});
