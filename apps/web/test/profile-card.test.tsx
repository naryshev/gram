import { act, screen, waitFor, within } from "@testing-library/react";
import { useShell } from "../src/state/shell.js";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { APP_ORIGIN } from "../src/lib/config.js";
import { bookmarkFriend } from "../src/lib/friends.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function signedInRuntime(options: { onGram?: boolean; kind?: "dm" | "group" } = {}) {
  const runtime = composerRuntime({ kind: options.kind ?? "dm" });
  runtime.apiUrl = "https://gram.test";
  runtime.chat.lookupWallet = async (raw: string) => ({
    accountId: raw,
    found: true,
    tinybars: 250_000_000n,
    hbar: "2.5",
    keyType: "ED25519",
    gramDeviceActive: options.onGram ?? (raw === "0.0.5678" || raw === "0.0.1234"),
    inboxTopic: "0.0.89",
    status:
      (options.onGram ?? (raw === "0.0.5678" || raw === "0.0.1234"))
        ? `${raw} has an active Gram device.`
        : `${raw} has no active Gram device yet.`,
  });
  runtime.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId === "0.0.1234") {
          return {
            accountId,
            displayName: "wunno.hbar",
            avatarUrl: null,
            bio: "Notes to self",
            sourceWallet: "HashPack",
          };
        }
        if (accountId === "0.0.5678") {
          return {
            accountId,
            displayName: "maya.hbar",
            avatarUrl: "https://cdn.example/maya.png",
            bio: "On Hedera",
            sourceWallet: "HashPack",
          };
        }
        return null;
      },
    },
  ];
  return runtime;
}

async function openDialog() {
  return screen.findByRole("dialog", { name: /profile/i });
}

describe("Profile Cards", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/explore/wallets") && !url.includes("/v1/explore/wallets/")) {
          return Response.json({
            items: [
              {
                account: "0.0.5678",
                onGram: true,
                handle: "maya.hbar",
                avatarUrl: "https://cdn.example/maya.png",
                hbarBalanceTinybar: "250000000",
                nftTokenIds: [],
                lastActiveAt: null,
                indexedAt: "2026-12-27T00:00:01Z",
              },
              {
                account: "0.0.8888",
                onGram: false,
                handle: null,
                avatarUrl: null,
                hbarBalanceTinybar: "100000000",
                nftTokenIds: [],
                lastActiveAt: null,
                indexedAt: "2026-12-27T00:00:01Z",
              },
            ],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );
  });

  it("opens a peer Profile Card from the 1:1 thread header", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", signedInRuntime());
    await user.click(await screen.findByRole("button", { name: /open profile for maya/i }));
    const dialog = await openDialog();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("maya.ħ")).toBeInTheDocument();
    expect(within(dialog).getByText("0.0.5678")).toBeInTheDocument();
    expect(within(dialog).getByText("On Hedera")).toBeInTheDocument();
    expect(within(dialog).getByText(/ℏ/)).toBeInTheDocument();
    expect(dialog.querySelector(".verified-mark.gold")).not.toBeNull();
    expect(await within(dialog).findByRole("button", { name: "Message" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Send HBAR" })).toBeInTheDocument();
  });

  it("opens your own Profile Card with You, Settings, and Copy", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderApp("/chats/0.0.1234", signedInRuntime());
    await screen.findByRole("navigation", { name: "App" });
    act(() => useShell.getState().openProfileCard("0.0.1234"));
    const dialog = await openDialog();
    expect(within(dialog).getByText("wunno.ħ")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "You" })).toHaveAttribute(
      "href",
      "/chats/0.0.1234",
    );
    expect(within(dialog).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "href",
      "/settings",
    );
    await user.click(within(dialog).getByRole("button", { name: /copy 0\.0\.x/i }));
    expect(writeText).toHaveBeenCalledWith("0.0.1234");
    expect(await within(dialog).findByText(/copied/i)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Message" })).not.toBeInTheDocument();
  });

  it("opens Profile Cards from Wallet Directory and Friends rows", async () => {
    const user = userEvent.setup();
    bookmarkFriend("0.0.1234", "0.0.5678");
    renderApp("/network", signedInRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.5678");
    const directory = await screen.findByLabelText("Wallet 0.0.5678");
    await user.click(within(directory).getByRole("button", { name: /open profile for maya/i }));
    expect(await openDialog()).toHaveTextContent("0.0.5678");
    await user.click(screen.getByRole("button", { name: "Close profile" }));
    expect(screen.queryByRole("dialog", { name: /profile/i })).not.toBeInTheDocument();

    const friends = screen.getByRole("region", { name: "Friends" });
    await user.click(within(friends).getByRole("button", { name: /open profile for maya/i }));
    expect(await openDialog()).toHaveTextContent("maya.ħ");
  });

  it("opens a Profile Card from live search WALLETS and from the group member list", async () => {
    const user = userEvent.setup();
    const searchView = renderApp("/chats/0.0.1234", signedInRuntime());
    await user.type(screen.getByLabelText("Search chats or 0.0.x"), "maya");
    const wallets = await screen.findByRole("region", { name: "WALLETS" });
    await user.click(within(wallets).getByRole("button", { name: /open profile for maya/i }));
    expect(await openDialog()).toHaveTextContent("0.0.5678");
    searchView.unmount();

    const userTwo = userEvent.setup();
    renderApp("/groups/group-1", signedInRuntime({ kind: "group" }));
    await userTwo.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await userTwo.click(within(inspector).getByRole("button", { name: /open profile for maya/i }));
    expect(await openDialog()).toHaveTextContent("0.0.5678");
  });

  it("closes with Escape, backdrop click, and the × button and restores focus", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", signedInRuntime());
    const trigger = await screen.findByRole("button", { name: /open profile for maya/i });
    await user.click(trigger);
    const dialog = await openDialog();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: /profile/i })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    await openDialog();
    await user.click(screen.getByRole("button", { name: "Close profile" }));
    expect(screen.queryByRole("dialog", { name: /profile/i })).not.toBeInTheDocument();

    await user.click(trigger);
    await openDialog();
    await user.click(screen.getByRole("button", { name: "Dismiss profile" }));
    expect(screen.queryByRole("dialog", { name: /profile/i })).not.toBeInTheDocument();
  });

  it("preserves directory verification before Message and opens the payment stepper for Send HBAR", async () => {
    const user = userEvent.setup();
    const runtime = signedInRuntime();
    const lookup = vi.fn(runtime.chat.lookupWallet);
    const openPeer = vi.fn(runtime.chat.openPeer);
    runtime.chat.lookupWallet = lookup;
    runtime.chat.openPeer = openPeer;
    renderApp("/chats/0.0.5678", runtime);
    await user.click(await screen.findByRole("button", { name: /open profile for maya/i }));
    const dialog = await openDialog();
    await user.click(await within(dialog).findByRole("button", { name: "Message" }));
    await waitFor(() => {
      expect(lookup).toHaveBeenCalledWith("0.0.5678");
      expect(openPeer).toHaveBeenCalledWith("0.0.5678");
    });
    expect(lookup.mock.invocationCallOrder[0]).toBeLessThan(openPeer.mock.invocationCallOrder[0]!);

    await user.click(await screen.findByRole("button", { name: /open profile for maya/i }));
    await user.click(await within(await openDialog()).findByRole("button", { name: "Send HBAR" }));
    expect(await screen.findByRole("dialog", { name: "Send HBAR payment" })).toBeInTheDocument();
    const payDialog = screen.getByRole("dialog", { name: "Send HBAR payment" });
    expect(within(payDialog).getByRole("button", { name: "Send" })).toBeInTheDocument();
    expect(within(payDialog).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("shows Invite for wallets that are not on Gram and toggles Friends with aria-pressed", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderApp("/network", signedInRuntime({ onGram: false }));
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.8888");
    const row = await screen.findByLabelText("Wallet 0.0.8888");
    await user.click(within(row).getByRole("button", { name: /open profile for 0\.0\.8888/i }));
    const dialog = await openDialog();
    expect(within(dialog).getByRole("button", { name: "Message" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Send HBAR" })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Invite" }));
    expect(writeText).toHaveBeenCalledWith(`${APP_ORIGIN}/connect`);
    const add = within(dialog).getByRole("button", { name: /add .* as friend/i });
    expect(add).toHaveAttribute("aria-pressed", "false");
    await user.click(add);
    expect(within(dialog).getByRole("button", { name: /remove .* from friends/i })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("never opens a verified Profile Card for invalid or 0x accounts", async () => {
    renderApp("/chats/0x52908400098527886E0F7030069857D2E4169EE7", signedInRuntime());
    expect(await screen.findByRole("alert")).toHaveTextContent(/0\.0\.x account IDs only/i);
    expect(screen.queryByRole("dialog", { name: /profile/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /open profile/i })).not.toBeInTheDocument();
  });
});
