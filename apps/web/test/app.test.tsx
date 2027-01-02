import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import { useShell } from "../src/state/shell.js";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { MISSING_PROJECT_ID_NOTICE } from "../src/lib/config.js";
import { useSession } from "../src/state/session.js";
import { chatMethodStubs } from "./chat-stubs.js";

function mockRuntime(overrides: Partial<AppRuntime> = {}): AppRuntime {
  return {
    projectId: null,
    directoryTopic: null,
    apiUrl: null,
    connector: {
      async connect() {
        throw new Error(MISSING_PROJECT_ID_NOTICE);
      },
      async restore() {
        return null;
      },
    },
    mirror: {
      async getAccount(accountId) {
        return {
          accountId,
          tinybars: 250_000_000n,
          hbar: "2.5",
          keyType: "ED25519",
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
    blobEndpoint: null,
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
      async openPeer(peer) {
        return { topicId: "0.0.8001", status: `Opened a mainnet thread with ${peer}.` };
      },
      async loadThread() {
        return [];
      },
      async sendText() {},
      async sendHbar(_peer, tinybars) {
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
        return "139e3940e64b5491";
      },
      async revokeDevice() {},
      listGroups() {
        return [];
      },
      async createGroup(name) {
        return {
          id: "group-1",
          name,
          topicId: "0.0.8002",
          owner: "0.0.1234",
          members: ["0.0.1234"],
          kind: "group" as const,
        };
      },
      async addGroupMembers() {
        return {
          id: "group-1",
          name: "Crew",
          topicId: "0.0.8002",
          owner: "0.0.1234",
          members: ["0.0.1234"],
          kind: "group" as const,
        };
      },
      async removeGroupMember() {
        return {
          id: "group-1",
          name: "Crew",
          topicId: "0.0.8002",
          owner: "0.0.1234",
          members: ["0.0.1234"],
          kind: "group" as const,
        };
      },
      async leaveGroup() {},
      async loadGroupThread() {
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
        return [];
      },
      async createServer(name) {
        return {
          id: "server-1",
          name,
          owner: "0.0.1234",
          admins: ["0.0.1234"],
          members: ["0.0.1234"],
          pending: [],
          channels: [{ id: "channel-1", name: "general", groupId: "group-1" }],
        };
      },
      async createChannel() {
        return {
          id: "server-1",
          name: "Hangout",
          owner: "0.0.1234",
          admins: ["0.0.1234"],
          members: ["0.0.1234"],
          pending: [],
          channels: [{ id: "channel-1", name: "general", groupId: "group-1" }],
        };
      },
      async createInvite() {
        return {
          invite: {
            code: "abcdefghijklmnopqrstuv",
            serverId: "server-1",
            createdBy: "0.0.1234",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 1000).toISOString(),
          },
          url: "https://app.usegram.app/i/abcdefghijklmnopqrstuv",
        };
      },
      async createGroupInvite() {
        return {
          invite: {
            code: "abcdefghijklmnopqrstuv",
            serverId: "",
            conversationId: "group-1",
            createdBy: "0.0.1234",
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
          },
          url: "https://app.usegram.app/i/abcdefghijklmnopqrstuv",
        };
      },
      lookupInvite() {
        return null;
      },
      async redeemInvite() {
        return { status: "unknown" as const, server: null };
      },
      async approvePending() {
        return {
          id: "server-1",
          name: "Hangout",
          owner: "0.0.1234",
          admins: ["0.0.1234"],
          members: ["0.0.1234"],
          pending: [],
          channels: [{ id: "channel-1", name: "general", groupId: "group-1" }],
        };
      },
    },
    profileProviders: [
      {
        id: "hashpack",
        walletName: "HashPack",
        async getProfile(accountId) {
          if (accountId !== "0.0.1234") return null;
          return {
            accountId,
            displayName: "user.hbar",
            avatarUrl: null,
            bio: null,
            sourceWallet: "HashPack",
          };
        },
      },
      {
        id: "blade",
        walletName: "Blade",
        async getProfile(accountId) {
          if (accountId !== "0.0.5678") return null;
          return {
            accountId,
            displayName: "peer-user",
            avatarUrl: null,
            bio: null,
            sourceWallet: "Blade",
          };
        },
      },
    ],
    ...overrides,
  };
}

function renderApp(path = "/", runtime: AppRuntime = mockRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Gram web shell", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("drops the top Beta banner strip on every main route", () => {
    renderApp("/settings");
    expect(document.querySelector(".beta")).not.toBeInTheDocument();
  });

  it("toggles light and dark theme via data-theme from Settings", async () => {
    const user = userEvent.setup();
    renderApp("/settings/chats");
    expect(screen.queryByRole("radio", { name: "Dark" })).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await user.click(screen.getByRole("radio", { name: "Light" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("keeps Settings off the main nav and opens it from the profile footer gear", async () => {
    const user = userEvent.setup();
    renderApp("/");
    expect(screen.getByRole("navigation", { name: "App" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /switch to dark theme/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Storage and data" })).toBeInTheDocument();
  });

  it("shows the connected wallet profile in the profile card", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/");
    await screen.findByRole("navigation", { name: "App" });
    act(() => useShell.getState().openProfileCard("0.0.1234"));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    expect(await within(dialog).findByText("user.ħ")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("0.0.1234");
    expect(dialog).not.toHaveTextContent("Verified account");
    expect(dialog).not.toHaveTextContent(/display only/);
  });

  it("restores a stored session without an interactive wallet prompt", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src/App.tsx"), "utf8");
    expect(source).toMatch(/ensureReady\(session, \{ interactiveDeviceLink: false \}\)/);
    const ensureReady = vi.fn(async () => undefined);
    const restored = createMemorySession({ accountId: "0.0.1234" });
    renderApp(
      "/",
      mockRuntime({
        connector: {
          async connect() {
            throw new Error("connect should not run during restore");
          },
          async restore() {
            return restored;
          },
        },
        chat: {
          ...mockRuntime().chat,
          ensureReady,
        },
      }),
    );
    await vi.waitFor(() => expect(ensureReady).toHaveBeenCalled());
    expect(ensureReady).toHaveBeenCalledWith(restored, { interactiveDeviceLink: false });
  });

  it("shows an honest setup notice when the Reown project ID is missing", () => {
    renderApp("/connect");
    expect(screen.getByRole("alert")).toHaveTextContent(MISSING_PROJECT_ID_NOTICE);
    expect(screen.queryByRole("button", { name: /demo/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/maya/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /simulated wallet/i })).not.toBeInTheDocument();
    expect(document.querySelector(".beta")).not.toBeInTheDocument();
  });

  it("rejects a 0x chat route and does not render the composer", () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/chats/0x52908400098527886E0F7030069857D2E4169EE7");
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    expect(screen.queryByLabelText("Message")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send hbar/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/Verified account 0x/)).not.toBeInTheDocument();
  });

  it("rejects a 0x address in the new-chat field", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/network");
    await user.type(
      screen.getByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("shows wallet profile metadata beside the verified account ID", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/chats");
    await screen.findByRole("navigation", { name: "App" });
    act(() => useShell.getState().openProfileCard("0.0.1234"));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    expect(await within(dialog).findByText("user.ħ")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("0.0.1234");
    expect(dialog.querySelector("[aria-label='Verified']")).not.toBeNull();
  });

  it("shows a wallet display name beside the peer 0.0.x ID", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/network");
    await user.type(screen.getByLabelText("Search wallets"), "0.0.5678");
    expect(await screen.findByText("peer-user")).toBeInTheDocument();
    expect(screen.getByLabelText("Wallet 0.0.5678")).toHaveTextContent("0.0.5678");
    expect(
      screen.getByLabelText("Wallet 0.0.5678").querySelector(".verified-mark.gold"),
    ).not.toBeNull();
    expect(screen.queryByText("Verified account 0.0.5678")).not.toBeInTheDocument();
    expect(screen.queryByText(/Blade profile · display only/)).not.toBeInTheDocument();
  });

  it("clears prior session threads when a different account connects", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.5678", text: "old thread" });
    const runtime = mockRuntime({
      projectId: "test-project",
      connector: {
        async connect() {
          return createMemorySession({ accountId: "0.0.9999" });
        },
        async restore() {
          return null;
        },
      },
    });
    renderApp("/connect", runtime);
    await user.click(screen.getByRole("button", { name: /connect wallet/i }));
    expect(useSession.getState().session?.accountId).toBe("0.0.9999");
    expect(useSession.getState().threads["0.0.5678"]).toBeUndefined();
  });

  it("falls back to the account ID when a peer has no wallet profile", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/network");
    await user.type(screen.getByLabelText("Search wallets"), "0.0.42");
    expect(await screen.findByLabelText("Wallet 0.0.42")).toHaveTextContent("0.0.42");
    expect(screen.queryByText("Verified account 0.0.42")).not.toBeInTheDocument();
    expect(screen.queryByText(/No wallet profile · showing account ID/)).not.toBeInTheDocument();
  });
});
