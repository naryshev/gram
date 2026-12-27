import { screen, waitFor } from "@testing-library/react";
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
  handle: "kabila-user",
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
    expect(await screen.findByRole("heading", { name: /wallet directory/i })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /connect a hedera wallet/i })).not.toBeInTheDocument();
    expect(await screen.findByText("kabila-user")).toBeInTheDocument();
    expect(screen.getByText("Verified account 0.0.5678")).toBeInTheDocument();
    expect(screen.getByText("2.5 ℏ")).toBeInTheDocument();
  });

  it("browses /v1/explore/wallets with All, On Gram, Named, and NFT holders filters", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname === "/v1/explore/wallets") {
          seen.push(url.searchParams.get("filter") ?? "all");
          if (url.searchParams.get("tokenId")) {
            expect(url.searchParams.get("tokenId")).toBe("0.0.42");
          }
          expect(url.searchParams.get("collection")).toBeNull();
          return Response.json({ items: [walletRow], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    expect(await screen.findByRole("button", { name: "All" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "On Gram" }));
    await user.click(screen.getByRole("button", { name: "Named" }));
    await user.click(screen.getByRole("button", { name: "NFT holders" }));
    await user.type(screen.getByLabelText("NFT collection ID"), "0.0.42");
    await waitFor(() => {
      expect(seen).toEqual(expect.arrayContaining(["all", "on_gram", "named", "nft_holders"]));
    });
  });

  it("rejects a 0x search and a 0x NFT collection filter", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/v1/explore/wallets") && !String(input).includes("/v1/explore/wallets/")) {
          return Response.json({ items: [], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/network", exploreRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "0x52908400098527886E0F7030069857D2E4169EE7");
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);

    await user.click(screen.getByRole("button", { name: "NFT holders" }));
    await user.type(screen.getByLabelText("NFT collection ID"), "0x52908400098527886E0F7030069857D2E4169EE7");
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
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
    expect(await screen.findByText(/directory needs the Gram API/i)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search wallets"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(lookupWallet).toHaveBeenCalledWith("0.0.5678");
    expect(await screen.findByText("Verified account 0.0.5678")).toBeInTheDocument();
  });

  it("bookmarks a Friend, messages an On Gram wallet after Directory verification, and copies an invite otherwise", async () => {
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
      status: raw === "0.0.5678" ? `${raw} has an active Gram device.` : `${raw} has no active Gram device yet.`,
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
        if (String(input).includes("/v1/explore/wallets") && !String(input).includes("/v1/explore/wallets/")) {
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
    expect(await screen.findByText("Verified account 0.0.5678")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /bookmark friend/i })[0]!);
    expect(await screen.findByRole("heading", { name: "Friends" })).toBeInTheDocument();
    expect(screen.getAllByText("0.0.5678").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /copy invite link/i }));
    expect(writeText).toHaveBeenCalled();
    expect(await screen.findByText("Copied")).toBeInTheDocument();

    await user.click(screen.getAllByRole("button", { name: /^message$/i })[0]!);
    await waitFor(() => {
      expect(lookupWallet).toHaveBeenCalledWith("0.0.5678");
      expect(openPeer).toHaveBeenCalledWith("0.0.5678");
    });
    expect(lookupWallet.mock.invocationCallOrder[0]).toBeLessThan(openPeer.mock.invocationCallOrder[0]!);
  });

  it("aborts a stale wallet directory fetch when the filter changes", async () => {
    const user = userEvent.setup();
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
    renderApp("/network", exploreRuntime());
    await user.click(await screen.findByRole("button", { name: "Named" }));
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
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/No wallet found/i);
    expect(screen.queryByText(/Handle search needs the Gram API/i)).not.toBeInTheDocument();
  });

  it("clears a pinned search hit when the filter changes", async () => {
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
    await user.click(screen.getByRole("button", { name: /search/i }));
    expect(await screen.findByText("Verified account 0.0.7777")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Named" }));
    await waitFor(() => {
      expect(screen.queryByText("Verified account 0.0.7777")).not.toBeInTheDocument();
    });
  });

  it("does not start a DM when Directory verification fails even if explore says onGram", async () => {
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
    await user.click(await screen.findByRole("button", { name: /^message$/i }));
    expect(await screen.findByText(/no verified Gram device binding/i)).toBeInTheDocument();
    expect(openPeer).not.toHaveBeenCalled();
  });
});
