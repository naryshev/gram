import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const walletRow = {
  account: "0.0.5678",
  onGram: true,
  handle: "peer-user",
  avatarUrl: "https://cdn.example/pfp.png",
  hbarBalanceTinybar: "250000000",
  nftTokenIds: ["0.0.42"],
  lastActiveAt: "2026-12-27T00:00:00Z",
  indexedAt: "2026-12-27T00:00:01Z",
};

function exploreRuntime(apiUrl: string | null = "https://gram.test") {
  const runtime = composerRuntime();
  runtime.apiUrl = apiUrl;
  return runtime;
}

describe("Connect networking hub", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("keeps the signed-out wallet sign-in screen on /connect", () => {
    renderApp("/connect");
    expect(screen.getByRole("heading", { name: /connect a hedera wallet/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /wallet directory/i })).not.toBeInTheDocument();
  });

  it("shows the signed-in Connect hub on /network without colliding with sign-in", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/v1/explore/wallets")) {
        return Response.json({ items: [walletRow], nextCursor: null });
      }
      return new Response("null", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/network", exploreRuntime());
    expect(await screen.findByRole("heading", { name: /wallet discovery/i })).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: /connect a hedera wallet/i }),
    ).not.toBeInTheDocument();
    await userEvent.setup().type(screen.getByLabelText("Search wallets"), "peer");
    expect(await screen.findByText("peer-user")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Wallet 0.0.5678").querySelector(".verified-mark.gold"),
    ).not.toBeNull();
    expect(screen.getByText("2.5 ℏ")).toBeInTheDocument();
    expect(screen.queryByText("Verified account 0.0.5678")).not.toBeInTheDocument();
    expect(screen.queryByText(/No wallet profile/)).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Wallet filters" })).not.toBeInTheDocument();
  });

  it("loads /v1/explore/wallets without filter pills or a collection filter", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname === "/v1/explore/wallets") {
          seen.push(url.searchParams.get("filter") ?? "all");
          expect(url.searchParams.get("tokenId")).toBeNull();
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    expect(await screen.findByRole("heading", { name: "Wallet discovery" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Wallet 0.0.5678")).not.toBeInTheDocument();
    await userEvent.setup().type(screen.getByLabelText("Search wallets"), "peer");
    expect(await screen.findByText("peer-user")).toBeInTheDocument();
    const directory = screen.getByRole("heading", { name: "Wallet discovery" }).closest("section");
    expect(directory).not.toBeNull();
    expect(within(directory!).queryByRole("button", { name: "All" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "On Gram" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Named" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "NFT holders" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("NFT collection ID")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(seen).toEqual(["all"]);
    });
  });

  it("rejects a 0x search with clear feedback", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (
          String(input).includes("/v1/explore/wallets") &&
          !String(input).includes("/v1/explore/wallets/")
        ) {
          return Response.json({ items: [], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    await user.type(
      await screen.findByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    expect(screen.queryByLabelText("NFT collection ID")).not.toBeInTheDocument();
  });

  it("falls back to Mirror Node 0.0.x lookup when VITE_GRAM_API_URL is unset", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = exploreRuntime(null);
    const lookupWallet = vi.fn(async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 100000000n,
      hbar: "1",
      keyType: "ED25519",
      gramDeviceActive: true,
      inboxTopic: "0.0.89",
      status: `${raw} has an active Gram device.`,
    }));
    runtime.chat.lookupWallet = lookupWallet;
    renderApp("/network", runtime);
    expect(
      await screen.findByText(/Handle search needs the Gram API/i),
    ).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search wallets"), "0.0.5678");
    expect(await screen.findByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
    expect(lookupWallet).toHaveBeenCalledWith("0.0.5678");
    expect(
      screen.getByLabelText("Wallet 0.0.5678").querySelector(".verified-mark.gold"),
    ).not.toBeNull();
    expect(screen.queryByText("Verified account 0.0.5678")).not.toBeInTheDocument();
  });

  it("adds a Friend in one click, messages an On Gram wallet after Directory verification, and invites otherwise", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = exploreRuntime();
    const lookupWallet = vi.fn(async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 1n,
      hbar: "0",
      keyType: "ED25519",
      gramDeviceActive: raw === "0.0.5678",
      inboxTopic: raw === "0.0.5678" ? "0.0.89" : null,
      status:
        raw === "0.0.5678"
          ? `${raw} has an active Gram device.`
          : `${raw} has no active Gram device yet.`,
    }));
    const openPeer = vi.fn(async (peer: string) => ({
      topicId: "0.0.8001",
      status: `Opened a mainnet thread with ${peer}.`,
    }));
    runtime.chat.lookupWallet = lookupWallet;
    runtime.chat.openPeer = openPeer;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (
          String(input).includes("/v1/explore/wallets") &&
          !String(input).includes("/v1/explore/wallets/")
        ) {
          return Response.json({
            items: [
              walletRow,
              { ...walletRow, account: "0.0.8888", onGram: false, handle: null, avatarUrl: null },
            ],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    renderApp("/network", runtime);
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.");
    expect(await screen.findByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
    expect(screen.queryByLabelText("Friend nickname for 0.0.5678")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Friend note for 0.0.5678")).not.toBeInTheDocument();

    const onGramCard = screen.getByLabelText("Wallet 0.0.5678");
    expect(onGramCard.querySelector(".verified-mark.gold")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Add peer-user as friend" }));
    expect(await screen.findByRole("heading", { name: "Friends" })).toBeInTheDocument();
    expect(screen.getAllByText("0.0.5678").length).toBeGreaterThan(0);
    expect(
      screen.getAllByRole("button", { name: "Remove peer-user from friends" }).length,
    ).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /^invite$/i }));
    expect(writeText).toHaveBeenCalled();
    expect(await screen.findByText("Copied")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /^message$/i })[0]!);
    await waitFor(() => {
      expect(lookupWallet).toHaveBeenCalledWith("0.0.5678");
      expect(openPeer).toHaveBeenCalledWith("0.0.5678");
    });
    expect(lookupWallet.mock.invocationCallOrder[0]).toBeLessThan(
      openPeer.mock.invocationCallOrder[0]!,
    );
  });

  it("aborts a stale wallet directory fetch when leaving Connect", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname === "/v1/explore/wallets") {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    const view = renderApp("/network", exploreRuntime());
    expect(await screen.findByRole("heading", { name: /wallet discovery/i })).toBeInTheDocument();
    await userEvent.setup().type(screen.getByLabelText("Search wallets"), "peer");
    await waitFor(() => {
      expect(signals.length).toBeGreaterThan(0);
    });
    view.unmount();
    expect(signals.some((signal) => signal.aborted)).toBe(true);
  });

  it("shows No wallet found when a handle lookup returns 404", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/explore/wallets/nobody.hbar")) {
          return new Response("missing", { status: 404 });
        }
        if (url.includes("/v1/explore/wallets")) {
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "nobody.hbar");
    expect(await screen.findByRole("alert")).toHaveTextContent(/No wallet found/i);
    expect(screen.queryByText(/Handle search needs the Gram API/i)).not.toBeInTheDocument();
  });

  it("pins a search hit above the directory list", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/v1/explore/wallets/alice.hbar")) {
          return Response.json({
            wallet: { ...walletRow, account: "0.0.7777", handle: "alice.hbar" },
          });
        }
        if (url.includes("/v1/explore/wallets")) {
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "alice.hbar");
    expect(await screen.findByLabelText("Wallet 0.0.7777")).toBeInTheDocument();
    expect(screen.getByText("alice.ħ")).toBeInTheDocument();
    expect(screen.queryByLabelText("Wallet 0.0.5678")).not.toBeInTheDocument();
  });

  it("opens a pending DM (and does not call openPeer) when Directory verification fails even if explore says onGram", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = exploreRuntime();
    runtime.chat.lookupWallet = async (raw: string) => ({
      accountId: raw,
      found: true,
      tinybars: 1n,
      hbar: "0",
      keyType: "ED25519",
      gramDeviceActive: false,
      inboxTopic: null,
      status: `${raw} has no verified Gram device binding.`,
    });
    const openPeer = vi.fn(async (peer: string) => ({
      topicId: "0.0.8001",
      status: `Opened a mainnet thread with ${peer}.`,
    }));
    runtime.chat.openPeer = openPeer;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/v1/explore/wallets")) {
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", runtime);
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.5678");
    await screen.findByLabelText("Wallet 0.0.5678");
    await user.click(await screen.findByRole("button", { name: /^message$/i }));
    expect(
      await screen.findByText(/0\.0\.5678 isn't on Gram yet — messages will be delivered when they join/i),
    ).toBeInTheDocument();
    expect(openPeer).not.toHaveBeenCalled();
  });
});
