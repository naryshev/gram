import { GROUP_INVITE_EXPIRED_COPY } from "../src/lib/group-invites.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { INVITE_PENDING_COPY, createInviteRecord, createServerRecord } from "../src/lib/servers.js";
import { useSession } from "../src/state/session.js";
import { MISSING_BLOB_STORE_NOTICE } from "../src/lib/config.js";
import { chatMethodStubs } from "./chat-stubs.js";

function runtimeWithInvite(): { runtime: AppRuntime; code: string } {
  const server = createServerRecord("Hangout", "0.0.1234");
  const invite = createInviteRecord(server.id, "0.0.1234");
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
        throw new Error(MISSING_BLOB_STORE_NOTICE);
      },
      async downloadAttachment() {
        throw new Error(MISSING_BLOB_STORE_NOTICE);
      },
    },
    chat: {
      ...chatMethodStubs(),
      async lookupInviteRemote(code: string) {
        return code === invite.code ? invite : null;
      },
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
            deviceId: "139e3940e64b5491",
            deviceSigningKeyHex: "11".repeat(32),
            inboxTopic: "0.0.88",
            linkedAt: "1.0",
            current: true,
          },
          {
            deviceId: "aaaaaaaaaaaaaaaa",
            deviceSigningKeyHex: "22".repeat(32),
            inboxTopic: "0.0.89",
            linkedAt: "2.0",
            current: false,
          },
        ];
      },
      currentDeviceId() {
        return "139e3940e64b5491";
      },
      async revokeDevice() {},
      listGroups() {
        return [];
      },
      async createGroup() {
        throw new Error("unused");
      },
      async addGroupMembers() {
        throw new Error("unused");
      },
      async removeGroupMember() {
        throw new Error("unused");
      },
      async leaveGroup() {},
      async loadGroupThread() {
        return [];
      },
      async sendGroupText() {},
      async sendAttachment() {
        throw new Error(MISSING_BLOB_STORE_NOTICE);
      },
      async downloadAttachment() {
        throw new Error(MISSING_BLOB_STORE_NOTICE);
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
        return { invite, url: `https://app.usegram.app/i/${invite.code}` };
      },
      lookupInvite(code: string) {
        return code === invite.code ? invite : null;
      },
      async redeemInvite(code: string) {
        if (code !== invite.code) return { status: "unknown" as const, server: null };
        server.pending = ["0.0.200"];
        return { status: "pending" as const, server };
      },
      async approvePending() {
        return server;
      },
    },
    profileProviders: [],
  } as unknown as AppRuntime;
  return { runtime, code: invite.code };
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

describe("invite landing and device UI", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows the pending copy after redeeming /i/:code", async () => {
    const { runtime, code } = runtimeWithInvite();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" }));
    renderApp(`/i/${code}`, runtime);
    expect(await screen.findByText(INVITE_PENDING_COPY)).toBeInTheDocument();
  });

  describe("framed invite redemption", () => {
    const originalTop = Object.getOwnPropertyDescriptor(window, "top");
    afterEach(() => {
      if (originalTop) Object.defineProperty(window, "top", originalTop);
      else delete (window as { top?: unknown }).top;
    });

    function setup(framed: boolean) {
      Object.defineProperty(window, "top", {
        configurable: true,
        get: () => (framed ? ({} as Window) : window),
      });
      const { runtime, code } = runtimeWithInvite();
      const redeem = vi.spyOn(runtime.chat, "redeemInvite");
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" }));
      renderApp(`/i/${code}`, runtime);
      return { redeem };
    }

    it("waits for confirmation before redeeming when framed", async () => {
      const { redeem } = setup(true);
      expect(await screen.findByText(/^Redeem invite .+ and join the community "Hangout" as 0\.0\.200\?$/)).toBeInTheDocument();
      expect(redeem).not.toHaveBeenCalled();
      const button = screen.getByRole("button", { name: "Continue" });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      expect(await screen.findByText(INVITE_PENDING_COPY)).toBeInTheDocument();
      expect(redeem).toHaveBeenCalledTimes(1);
    });

    it("does not redeem a framed invite when cancelled", async () => {
      const { redeem } = setup(true);
      await screen.findByText(/^Redeem invite .+ and join the community "Hangout" as 0\.0\.200\?$/);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByText("Invite not redeemed.")).toBeInTheDocument();
      expect(redeem).not.toHaveBeenCalled();
    });

    it("waits for the invite to load before asking to redeem it when framed", async () => {
      Object.defineProperty(window, "top", { configurable: true, get: () => ({}) });
      const { runtime, code } = runtimeWithInvite();
      const invite = runtime.chat.lookupInvite(code)!;
      let resolveLookup!: (value: typeof invite) => void;
      runtime.chat.lookupInviteRemote = () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        });
      const redeem = vi.spyOn(runtime.chat, "redeemInvite");
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" }));
      renderApp(`/i/${code}`, runtime);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(redeem).not.toHaveBeenCalled();

      await act(async () => {
        resolveLookup(invite);
      });
      expect(
        await screen.findByText(`Redeem invite ${code} and join the community "Hangout" as 0.0.200?`),
      ).toBeInTheDocument();
      expect(redeem).not.toHaveBeenCalled();
    });

    it("names the target group in the framed invite confirmation", async () => {
      Object.defineProperty(window, "top", { configurable: true, get: () => ({}) });
      const { runtime, code } = runtimeWithInvite();
      const invite = { ...runtime.chat.lookupInvite(code)!, serverId: "", conversationId: "group-1" };
      runtime.chat.lookupInviteRemote = async () => invite;
      runtime.chat.listGroups = () => [
        { id: "group-1", name: "Weekend hikers" } as ReturnType<typeof runtime.chat.listGroups>[number],
      ];
      const redeem = vi.spyOn(runtime.chat, "redeemInvite");
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" }));
      renderApp(`/i/${code}`, runtime);
      expect(
        await screen.findByText(`Redeem invite ${code} and join the group "Weekend hikers" as 0.0.200?`),
      ).toBeInTheDocument();
      expect(redeem).not.toHaveBeenCalled();
    });

    it("does not ask to redeem an unknown or expired invite when framed", async () => {
      Object.defineProperty(window, "top", { configurable: true, get: () => ({}) });
      const { runtime, code } = runtimeWithInvite();
      const invite = runtime.chat.lookupInvite(code)!;
      runtime.chat.lookupInviteRemote = async () => ({ ...invite, expiresAt: new Date(0).toISOString() });
      const redeem = vi.spyOn(runtime.chat, "redeemInvite");
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" }));
      renderApp(`/i/${code}`, runtime);
      expect(await screen.findByText(GROUP_INVITE_EXPIRED_COPY)).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(redeem).not.toHaveBeenCalled();
    });

    it("redeems automatically without a dialog when not framed", async () => {
      const { redeem } = setup(false);
      expect(await screen.findByText(INVITE_PENDING_COPY)).toBeInTheDocument();
      expect(redeem).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/^Redeem invite .+ and join the community "Hangout" as 0\.0\.200\?$/)).toBeNull();
    });
  });

  it("shows an honest miss when the invite code is not on this device", () => {
    const { runtime } = runtimeWithInvite();
    renderApp("/i/not-a-valid-code", runtime);
    expect(screen.getByRole("alert")).toHaveTextContent(/not available on this device/);
  });

  it("rejects a 0x invite route", () => {
    const { runtime } = runtimeWithInvite();
    renderApp("/i/0x52908400098527886E0F7030069857D2E4169EE7", runtime);
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("asks for confirmation before revoking the current device", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup();
    const { runtime } = runtimeWithInvite();
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings/devices", runtime);
    await user.click(await screen.findByRole("button", { name: /This device/ }));
    const revokeButtons = await screen.findAllByRole("button", { name: "Revoke" });
    await user.click(revokeButtons[0]!);
    expect(confirm).toHaveBeenCalled();
  });

  it("lists the current device separately from other bound devices", async () => {
    const { runtime } = runtimeWithInvite();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings/devices", runtime);
    expect(await screen.findByText(/This device/)).toBeInTheDocument();
    expect(screen.getByText("Linked device")).toBeInTheDocument();
    expect(screen.getByText("2 of 5 devices linked")).toBeInTheDocument();
  });

  it("shows an honest attachment notice when no blob store is configured", async () => {
    const { runtime } = runtimeWithInvite();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/chats/0.0.5678", runtime);
    const input = await screen.findByLabelText("Attach encrypted file");
    const file = new File([new Uint8Array(MAX_OVERSIZE_SAFE)], "note.txt", { type: "text/plain" });
    await userUpload(input, file);
    expect(await screen.findByRole("alert")).toHaveTextContent(MISSING_BLOB_STORE_NOTICE);
  });

  it("rejects a 0x group member account in the create-group field", async () => {
    const { default: userEvent } = await import("@testing-library/user-event");
    const user = userEvent.setup();
    const { runtime } = runtimeWithInvite();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/groups", runtime);
    await user.type(screen.getByLabelText("Group name"), "Crew");
    await user.type(
      screen.getByLabelText("Group member account IDs"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(screen.getByRole("button", { name: /create group/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });

  it("rejects an attachment over the 8 MB cap in the composer", async () => {
    const { runtime } = runtimeWithInvite();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/chats/0.0.5678", runtime);
    const input = await screen.findByLabelText("Attach encrypted file");
    const file = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "big.bin");
    await userUpload(input, file);
    expect(await screen.findByRole("alert")).toHaveTextContent(/8 MB/);
  });
});

const MAX_OVERSIZE_SAFE = 12;

async function userUpload(input: HTMLElement, file: File) {
  const { default: userEvent } = await import("@testing-library/user-event");
  const user = userEvent.setup();
  await user.upload(input as HTMLInputElement, file);
}
