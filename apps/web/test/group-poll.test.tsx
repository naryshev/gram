import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { mergeChatBubbles } from "../src/lib/bubbles.js";
import { useSession } from "../src/state/session.js";
import { chatMethodStubs } from "./chat-stubs.js";

function pollRuntime(kind: "group" | "channel"): AppRuntime {
  let loads = 0;
  const group = {
    id: "group-1",
    name: kind === "group" ? "Crew" : "#general",
    topicId: "0.0.8002",
    owner: "0.0.1234",
    members: ["0.0.1234", "0.0.2000", "0.0.3000"],
    kind,
    serverId: kind === "channel" ? "server-1" : undefined,
    channelId: kind === "channel" ? "channel-1" : undefined,
  };
  const server = {
    id: "server-1",
    name: "Hangout",
    owner: "0.0.1234",
    admins: ["0.0.1234"],
    members: ["0.0.1234"],
    pending: [],
    channels: [{ id: "channel-1", name: "general", groupId: "group-1" }],
  };
  return {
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
      currentDeviceId() {
        return null;
      },
      async revokeDevice() {},
      listGroups() {
        return [group];
      },
      async createGroup() {
        return group;
      },
      async addGroupMembers() {
        return group;
      },
      async removeGroupMember() {
        return group;
      },
      async leaveGroup() {},
      async loadGroupThread() {
        loads += 1;
        if (loads === 1) {
          return [{ from: "0.0.2000", text: "hello from poll", consensusTimestamp: "1.1" }];
        }
        return [];
      },
      async sendGroupText() {},
      async sendAttachment() {
        return { from: "0.0.1234" };
      },
      async downloadAttachment() {
        return new Uint8Array();
      },
      blobStoreConfigured() {
        return false;
      },
      listServers() {
        return [server];
      },
      async createServer() {
        return server;
      },
      async createChannel() {
        return server;
      },
      async createInvite() {
        throw new Error("unused");
      },
      lookupInvite() {
        return null;
      },
      async redeemInvite() {
        return { status: "unknown" as const, server: null };
      },
      async approvePending() {
        return server;
      },
    },
    profileProviders: [],
  } as unknown as AppRuntime;
}

function renderApp(path: string, runtime: AppRuntime) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("group and channel polling", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("keeps group messages visible after a second empty poll", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/groups/group-1", pollRuntime("group"));
    expect(await screen.findByText("hello from poll")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 4100));
    expect(screen.getByText("hello from poll")).toBeInTheDocument();
  }, 8000);

  it("keeps channel messages visible after a second empty poll", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/servers/server-1/channel-1", pollRuntime("channel"));
    expect(await screen.findByText("hello from poll")).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 4100));
    expect(screen.getByText("hello from poll")).toBeInTheDocument();
  }, 8000);

  it("replaces an optimistic bubble with the committed consensus copy", () => {
    const merged = mergeChatBubbles(
      [{ from: "0.0.1234", text: "hello from poll" }],
      [{ from: "0.0.1234", text: "hello from poll", consensusTimestamp: "1.1" }],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.consensusTimestamp).toBe("1.1");
  });
});
