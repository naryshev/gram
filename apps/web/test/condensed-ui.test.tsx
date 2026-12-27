import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

describe("condensed Home, Connect, and wallet directory", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows only Home and Connect in the primary nav and mobile dock labels", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const nav = await screen.findByRole("navigation", { name: "App" });
    expect([...nav.querySelectorAll("a")].map((link) => link.textContent)).toEqual([
      "Home",
      "Connect",
    ]);
    expect(nav).not.toHaveTextContent("Servers");
  });

  it("keeps /servers and /i/:code reachable when opened directly", async () => {
    const servers = renderApp("/servers", composerRuntime({ kind: "channel" }));
    expect(await screen.findByRole("heading", { name: /server browser/i })).toBeInTheDocument();
    servers.unmount();

    renderApp("/i/abcdefghijklmnopqrstuv", composerRuntime());
    expect(await screen.findByRole("heading", { name: /invite/i })).toBeInTheDocument();
  });

  it("collapses and expands CHANNELS and CHATS in the left sidebar", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    renderApp("/chats/0.0.1234", composerRuntime({ kind: "group" }));

    const channels = await screen.findByRole("navigation", { name: "CHANNELS" });
    const chats = screen.getByRole("navigation", { name: "CHATS" });
    const channelsToggle = within(channels).getByRole("button", { name: "CHANNELS" });
    const chatsToggle = within(chats).getByRole("button", { name: "CHATS" });

    expect(channelsToggle).toHaveAttribute("aria-expanded", "true");
    expect(chatsToggle).toHaveAttribute("aria-expanded", "true");
    expect(within(channels).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(within(chats).getByRole("link", { name: "Saved Notes · You" })).toBeInTheDocument();
    expect(within(chats).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();

    await user.click(channelsToggle);
    expect(channelsToggle).toHaveAttribute("aria-expanded", "false");
    expect(within(channels).queryByRole("link", { name: "Crew" })).not.toBeInTheDocument();
    expect(within(chats).getByRole("link", { name: "Saved Notes · You" })).toBeInTheDocument();

    await user.click(chatsToggle);
    expect(chatsToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      within(chats).queryByRole("link", { name: "Saved Notes · You" }),
    ).not.toBeInTheDocument();

    await user.click(channelsToggle);
    await user.click(chatsToggle);
    expect(channelsToggle).toHaveAttribute("aria-expanded", "true");
    expect(chatsToggle).toHaveAttribute("aria-expanded", "true");
    expect(within(channels).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(within(chats).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();
  });

  it("condenses the wallet directory to search, gold checks, and a Friend toggle", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    runtime.apiUrl = "https://gram.test";
    runtime.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 250_000_000n,
      hbar: "2.5",
      keyType: "ED25519",
      gramDeviceActive: raw === "0.0.5678",
      inboxTopic: raw === "0.0.5678" ? "0.0.89" : null,
      status:
        raw === "0.0.5678"
          ? `${raw} has an active Gram device.`
          : `${raw} has no active Gram device yet.`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (
          String(input).includes("/v1/explore/wallets") &&
          !String(input).includes("/v1/explore/wallets/")
        ) {
          return Response.json({
            items: [
              {
                account: "0.0.5678",
                onGram: true,
                handle: "kabila-user",
                avatarUrl: null,
                hbarBalanceTinybar: "250000000",
                nftTokenIds: [],
                lastActiveAt: "2026-12-27T00:00:00Z",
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

    renderApp("/network", runtime);
    expect(await screen.findByRole("heading", { name: "Wallet directory" })).toBeInTheDocument();
    expect(screen.getByLabelText("Search wallets")).toHaveAttribute(
      "placeholder",
      "0.0.12345 or name.hbar",
    );
    expect(screen.queryByRole("button", { name: "All" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "On Gram" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Named" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "NFT holders" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("NFT collection ID")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Directory names and pictures stay display-only/),
    ).not.toBeInTheDocument();

    const verified = await screen.findByLabelText("Wallet 0.0.5678");
    expect(verified).toHaveTextContent("kabila-user");
    expect(verified).toHaveTextContent("2.5 ℏ");
    expect(verified.querySelector(".verified-mark.gold")).not.toBeNull();
    expect(within(verified).getByRole("button", { name: "Message" })).toBeInTheDocument();
    expect(within(verified).queryByLabelText(/Friend nickname/)).not.toBeInTheDocument();
    expect(within(verified).queryByLabelText(/Friend note/)).not.toBeInTheDocument();
    expect(verified).not.toHaveTextContent("Verified account");
    expect(verified).not.toHaveTextContent("No wallet profile");

    const unverified = screen.getByLabelText("Wallet 0.0.8888");
    expect(unverified).toHaveTextContent("0.0.8888");
    expect(unverified.querySelector(".verified-mark.gold")).toBeNull();
    expect(within(unverified).getByRole("button", { name: "Invite" })).toBeInTheDocument();

    await user.click(within(verified).getByRole("button", { name: "Add Friend" }));
    expect(within(verified).getByRole("button", { name: "Friends" })).toBeInTheDocument();
    await user.click(within(verified).getByRole("button", { name: "Friends" }));
    expect(within(verified).getByRole("button", { name: "Add Friend" })).toBeInTheDocument();

    await user.type(
      screen.getByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
  });
});
