import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { ApiError } from "@gram/api-client";
import { CONNECTION_INTERRUPTED_MESSAGE, isTransientSyncError } from "../src/lib/chat-service.js";
import { useSession } from "../src/state/session.js";
import { chatMethodStubs } from "./chat-stubs.js";

function makeReconnectRuntime(kind: "dm" | "group" | "channel") {
  let offline = true;
  const realtimeListeners = new Set<() => void>();
  const group = {
    id: "grp-1",
    name: kind === "group" ? "Reconnect Group" : "#reconnect",
    topicId: "0.0.8100",
    owner: "0.0.1234",
    members: ["0.0.1234", "0.0.2000"],
    kind: kind === "channel" ? ("channel" as const) : ("group" as const),
    serverId: kind === "channel" ? "srv-1" : undefined,
    channelId: kind === "channel" ? "ch-1" : undefined,
  };
  const server = {
    id: "srv-1",
    name: "Reconnect Server",
    owner: "0.0.1234",
    admins: ["0.0.1234"],
    members: ["0.0.1234"],
    pending: [],
    channels: [{ id: "ch-1", name: "reconnect", groupId: "grp-1" }],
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
        return { accountId, tinybars: 1n, hbar: "0", keyType: "ED25519" as const, keyHex: "11".repeat(32) };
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
        throw new Error("unused");
      },
      async downloadAttachment() {
        throw new Error("unused");
      },
    },
    chat: {
      ...chatMethodStubs(),
      async ensureReady() {},
      async openPeer() {
        return { topicId: "0.0.8101", status: "ok" };
      },
      hasActiveDm() {
        return true;
      },
      async pollInbox() {
        if (offline) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
        return [];
      },
      async loadThread() {
        if (offline) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
        return [{ id: "dm-rec-1", from: "0.0.2000", text: "Backfilled DM", consensusTimestamp: "1700000001.000000000", sequence: 1 }];
      },
      async loadGroupThread() {
        if (offline) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
        return [{ id: "grp-rec-1", from: "0.0.2000", text: "Backfilled Group", consensusTimestamp: "1700000002.000000000", sequence: 1 }];
      },
      listGroups() {
        return [group];
      },
      listServers() {
        return kind === "channel" ? [server] : [];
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
    setOnline() {
      offline = false;
    },
    emitRealtime() {
      for (const l of realtimeListeners) l();
    },
  };
}

describe("CB-03: offline/reconnect sync ticks never leak unhandled rejections", () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };

  beforeEach(() => {
    rejections.length = 0;
    process.on("unhandledRejection", onRejection);
    localStorage.clear();
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  afterEach(() => {
    process.off("unhandledRejection", onRejection);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("suppresses transient offline errors in ChatsPage tick and backfills once online", async () => {
    vi.useFakeTimers();
    const { runtime, setOnline, emitRealtime } = makeReconnectRuntime("dm");
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/chats/0.0.2000"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);

    setOnline();
    await act(async () => {
      emitRealtime();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);
    expect(screen.getAllByText("Backfilled DM").length).toBeGreaterThanOrEqual(1);
  });

  it("suppresses transient offline errors in GroupsPage tick and backfills on next poll", async () => {
    vi.useFakeTimers();
    const { runtime, setOnline } = makeReconnectRuntime("group");
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/groups/grp-1"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);

    setOnline();
    await act(async () => {
      vi.advanceTimersByTime(4000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);
    expect(screen.getByText("Backfilled Group")).toBeTruthy();
  });

  it("suppresses transient offline errors in ServersPage tick and backfills on next poll", async () => {
    vi.useFakeTimers();
    const { runtime, setOnline } = makeReconnectRuntime("channel");
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={["/servers/srv-1/ch-1"]}>
          <App runtime={runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);

    setOnline();
    await act(async () => {
      vi.advanceTimersByTime(4000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toHaveLength(0);
    expect(screen.getByText("Backfilled Group")).toBeTruthy();
  });

  it("N1: classifies transient errors narrowly and never swallows 401/403 or programming errors", () => {
    expect(isTransientSyncError(new Error(CONNECTION_INTERRUPTED_MESSAGE))).toBe(true);
    expect(isTransientSyncError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientSyncError(new ApiError(503, "UNAVAILABLE", "down", null))).toBe(true);
    expect(isTransientSyncError(new ApiError(429, "RATE_LIMITED", "slow down", null))).toBe(true);

    expect(isTransientSyncError(new ApiError(401, "UNAUTHORIZED", "expired", null))).toBe(false);
    expect(isTransientSyncError(new ApiError(403, "FORBIDDEN", "denied", null))).toBe(false);
    expect(isTransientSyncError(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });

  it("N1: rethrows non-transient 401 auth errors in ChatsPage, GroupsPage, and ServersPage instead of swallowing them", async () => {
    vi.useFakeTimers();
    const authErr = new ApiError(401, "UNAUTHORIZED", "session expired", null);

    // ChatsPage
    const dm = makeReconnectRuntime("dm");
    dm.runtime.chat.pollInbox = vi.fn(async () => {
      throw authErr;
    });
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const qc1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const u1 = render(
      <QueryClientProvider client={qc1}>
        <MemoryRouter initialEntries={["/chats/0.0.2000"]}>
          <App runtime={dm.runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toContain(authErr);
    u1.unmount();

    // GroupsPage
    rejections.length = 0;
    const grp = makeReconnectRuntime("group");
    grp.runtime.chat.pollInbox = vi.fn(async () => {
      throw authErr;
    });
    const qc2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const u2 = render(
      <QueryClientProvider client={qc2}>
        <MemoryRouter initialEntries={["/groups/grp-1"]}>
          <App runtime={grp.runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toContain(authErr);
    u2.unmount();

    // ServersPage
    rejections.length = 0;
    const srv = makeReconnectRuntime("channel");
    srv.runtime.chat.loadGroupThread = vi.fn(async () => {
      throw authErr;
    });
    const qc3 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const u3 = render(
      <QueryClientProvider client={qc3}>
        <MemoryRouter initialEntries={["/servers/srv-1/ch-1"]}>
          <App runtime={srv.runtime} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rejections).toContain(authErr);
    u3.unmount();
  });
});
