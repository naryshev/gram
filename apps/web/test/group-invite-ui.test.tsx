import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { GROUP_INVITE_TTL_MS } from "../src/lib/group-invites.js";
import { createChatService } from "../src/lib/chat-service.js";
import { memoryKeyStore } from "@gram/crypto";
import { useSession } from "../src/state/session.js";
import { chatMethodStubs } from "./chat-stubs.js";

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

function soloGroupRuntime(): AppRuntime {
  const group = {
    id: "group-solo",
    name: "Just me",
    topicId: "0.0.8002",
    owner: "0.0.1234",
    members: ["0.0.1234"],
    kind: "group" as const,
  };
  const invite = {
    code: "abcdefghijklmnopqrstuv",
    serverId: "",
    conversationId: group.id,
    createdBy: "0.0.1234",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + GROUP_INVITE_TTL_MS).toISOString(),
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
        return [
          {
            deviceId: "77e86bbca72e5705",
            deviceSigningKeyHex: "11".repeat(32),
            inboxTopic: "0.0.88",
            linkedAt: "1798394899.460000000",
            current: true,
          },
          {
            deviceId: "aaaaaaaaaaaaaaaa",
            deviceSigningKeyHex: "22".repeat(32),
            inboxTopic: "0.0.89",
            linkedAt: "1798394899.460000000",
            current: false,
          },
        ];
      },
      currentDeviceId() {
        return "77e86bbca72e5705";
      },
      async revokeDevice() {},
      listGroups() {
        return [group];
      },
      async createGroup(name: string, members: string[]) {
        return { ...group, name, members: ["0.0.1234", ...members] };
      },
      async addGroupMembers() {
        return group;
      },
      async removeGroupMember() {
        return group;
      },
      async leaveGroup() {},
      async loadGroupThread() {
        return [];
      },
      async sendGroupText() {},
      async sendAttachment() {
        throw new Error("unused");
      },
      async downloadAttachment() {
        return new Uint8Array();
      },
      blobStoreConfigured() {
        return false;
      },
      listServers() {
        return [];
      },
      async createServer() {
        throw new Error("unused");
      },
      async createChannel() {
        throw new Error("unused");
      },
      async createInvite() {
        throw new Error("unused");
      },
      async createGroupInvite() {
        return { invite, url: `https://app.usegram.app/i/${invite.code}` };
      },
      lookupInvite(code: string) {
        return code === invite.code ? invite : null;
      },
      async lookupInviteRemote(code: string) {
        return code === invite.code ? invite : null;
      },
      async redeemInvite(code: string) {
        if (code !== invite.code) return { status: "unknown" as const, server: null };
        return { status: "pending" as const, server: null, groupId: group.id };
      },
      async approvePending() {
        throw new Error("unused");
      },
    },
    profileProviders: [],
  } as unknown as AppRuntime;
}

describe("solo group invite UI and device labels", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("creates a group with an empty optional member field", async () => {
    const user = userEvent.setup();
    const runtime = soloGroupRuntime();
    const createGroup = vi.fn(async (name: string) => ({
      id: "group-solo",
      name,
      topicId: "0.0.8002",
      owner: "0.0.1234",
      members: ["0.0.1234"],
      kind: "group" as const,
    }));
    runtime.chat.createGroup = createGroup;
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/groups", runtime);
    expect(screen.getByLabelText("Group member account IDs")).toHaveAttribute(
      "placeholder",
      "Optional: 0.0.12345 0.0.67890 (or invite later)",
    );
    await user.type(screen.getByLabelText("Group name"), "Just me");
    await user.click(screen.getByRole("button", { name: /create group/i }));
    expect(createGroup).toHaveBeenCalledWith("Just me", []);
  });

  it("shows in-app invite and a 3-day invite link for a solo group", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/groups/group-solo", soloGroupRuntime());
    expect(await screen.findByText(/invite people/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    expect(inspector).toHaveTextContent(/in-app invite/i);
    await user.click(within(inspector).getByRole("button", { name: /create invite link/i }));
    expect(await within(inspector).findByText(/Expires in 3 days/)).toBeInTheDocument();
    expect(
      within(inspector).getByText(/app\.usegram\.app\/i\/abcdefghijklmnopqrstuv/),
    ).toBeInTheDocument();
  });

  it("rejects a 0x address in the in-app group invite field", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/groups/group-solo", soloGroupRuntime());
    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await user.type(
      within(inspector).getByLabelText("Add group member account ID"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(within(inspector).getByRole("button", { name: /add member/i }));
    expect(await within(inspector).findByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("shows the expired copy when GET /v1/invites/:code returns 410 and the local store is empty", async () => {
    const code = "expiredremoteinvite01";
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      "0.0.77",
      () => memoryKeyStore(),
      undefined,
      {
        apiUrl: "https://gram.test",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === `/v1/invites/${code}`) {
            return new Response(
              JSON.stringify({ error: { code: "INVITE_EXPIRED", message: "Invite link expired" } }),
              { status: 410, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("null", { status: 404 });
        },
      },
    );
    const runtime = soloGroupRuntime();
    runtime.apiUrl = "https://gram.test";
    runtime.chat = chat;
    renderApp(`/i/${code}`, runtime);
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite link has expired");
    expect(screen.queryByText(/not available on this device/i)).not.toBeInTheDocument();
  });

  it("shows that a group invite link has expired", async () => {
    const runtime = soloGroupRuntime();
    const expired = {
      code: "expiredinviteexpired1",
      serverId: "",
      conversationId: "group-solo",
      createdBy: "0.0.1234",
      createdAt: new Date(Date.now() - GROUP_INVITE_TTL_MS - 1000).toISOString(),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    runtime.chat.lookupInvite = (code: string) => (code === expired.code ? expired : null);
    runtime.chat.lookupInviteRemote = async (code: string) =>
      code === expired.code ? expired : null;
    runtime.chat.redeemInvite = async () => ({ status: "expired" as const, server: null });
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.2000" }));
    renderApp(`/i/${expired.code}`, runtime);
    expect(await screen.findByRole("alert")).toHaveTextContent("This invite link has expired");
  });

  it("renders generic device labels, a short id badge, and a readable linked date", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings/devices", soloGroupRuntime());
    expect(await screen.findByText(/This device/)).toBeInTheDocument();
    expect(screen.getByText("Linked device")).toBeInTheDocument();
    expect(screen.queryByText("aaaa…aaaa")).not.toBeInTheDocument();
    expect(screen.getAllByText(/Linked [A-Z][a-z]{2} \d{1,2}, 2026$/).length).toBeGreaterThan(0);
    expect(screen.queryByText("1798394899.460000000")).not.toBeInTheDocument();
    expect(screen.queryByText("Other bound device")).not.toBeInTheDocument();
  });
});
