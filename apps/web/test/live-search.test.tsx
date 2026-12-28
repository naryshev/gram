import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function searchRuntime(apiUrl: string | null = "https://gram.test") {
  const runtime = composerRuntime({ kind: "group" });
  runtime.apiUrl = apiUrl;
  runtime.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId === "0.0.5678") {
          return {
            accountId,
            displayName: "maya.hbar",
            avatarUrl: null,
            bio: null,
            sourceWallet: "HashPack",
          };
        }
        return null;
      },
    },
  ];
  runtime.chat.lookupWallet = async (raw: string) => ({
    accountId: raw,
    found: raw.startsWith("0.0."),
    tinybars: 250_000_000n,
    hbar: "2.5",
    keyType: "ED25519",
    gramDeviceActive: raw === "0.0.5678",
    inboxTopic: raw === "0.0.5678" ? "0.0.89" : null,
    status: `${raw} lookup`,
  });
  return runtime;
}

describe("live categorized sidebar search", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", {
      from: "0.0.5678",
      text: "the picnic is at noon",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        const wallet = {
          account: "0.0.5678",
          onGram: true,
          handle: "maya.hbar",
          avatarUrl: null,
          hbarBalanceTinybar: "250000000",
          nftTokenIds: [],
          lastActiveAt: null,
          indexedAt: "2026-12-27T00:00:01Z",
        };
        const needle = (
          url.searchParams.get("q") ?? decodeURIComponent(url.pathname.split("/").pop() ?? "")
        ).toLowerCase();
        const matches =
          needle.includes("maya") || needle.includes("0.0.5678") || needle.includes("5678");
        if (url.pathname.includes("/v1/explore/wallets/")) {
          if (!matches) return new Response("null", { status: 404 });
          return Response.json({ wallet });
        }
        if (url.pathname === "/v1/explore/wallets") {
          return Response.json({
            items: matches || !url.searchParams.get("q") ? [wallet] : [],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );
  });

  it("renders CHANNELS, CHATS, WALLETS, and MESSAGES as you type and hides empty categories", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", searchRuntime());
    expect(await screen.findByRole("navigation", { name: "Conversations" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search chats or 0.0.x"), "Crew");
    expect(await screen.findByRole("region", { name: "CHANNELS" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "CHATS" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "MESSAGES" })).not.toBeInTheDocument();

    await user.clear(screen.getByLabelText("Search chats or 0.0.x"));
    expect(await screen.findByRole("link", { name: /maya/i })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search chats or 0.0.x"), "maya");
    expect(await screen.findByRole("region", { name: "CHATS" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "WALLETS" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "CHANNELS" })).not.toBeInTheDocument();
    const wallets = screen.getByRole("region", { name: "WALLETS" });
    expect(within(wallets).getByText("maya.ħ")).toBeInTheDocument();
    expect(wallets.querySelector(".verified-mark.gold")).not.toBeNull();
  });

  it("jumps from a MESSAGES snippet to the matching thread", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", searchRuntime());
    await user.type(await screen.findByLabelText("Search chats or 0.0.x"), "picnic");
    const messages = await screen.findByRole("region", { name: "MESSAGES" });
    expect(within(messages).getByText(/picnic is at noon/i)).toBeInTheDocument();
    await user.click(within(messages).getByRole("link", { name: /picnic/i }));
    expect(await screen.findByLabelText("Chat with 0.0.5678")).toBeInTheDocument();
  });

  it("debounces wallet lookup, aborts stale requests, rejects 0x, and falls back to Mirror Node", async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    let aborted = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        seen.push(url);
        if (init?.signal) {
          init.signal.addEventListener("abort", () => {
            aborted += 1;
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (url.includes("/v1/explore/wallets")) {
          return Response.json({ items: [], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/chats/0.0.1234", searchRuntime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.type(input, "maya");
    await waitFor(() => {
      expect(seen.some((url) => url.includes("/v1/explore/wallets"))).toBe(true);
    });
    await user.type(input, "x");
    await waitFor(() => {
      expect(aborted).toBeGreaterThan(0);
    });

    await user.clear(input);
    await user.type(input, "0x52908400098527886E0F7030069857D2E4169EE7");
    expect(await screen.findByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    expect(screen.queryByRole("region", { name: "WALLETS" })).not.toBeInTheDocument();
  });

  it("falls back to Mirror Node lookup for 0.0.x when the Gram API URL is unset", async () => {
    const user = userEvent.setup();
    const mirrorRuntime = searchRuntime(null);
    const lookup = vi.fn(mirrorRuntime.chat.lookupWallet);
    mirrorRuntime.chat.lookupWallet = lookup;
    renderApp("/chats/0.0.1234", mirrorRuntime);
    await user.type(await screen.findByLabelText("Search chats or 0.0.x"), "0.0.5678");
    await waitFor(() => {
      expect(lookup).toHaveBeenCalledWith("0.0.5678");
    });
    expect(await screen.findByRole("region", { name: "WALLETS" })).toBeInTheDocument();
  });

  it("shows the empty search copy and restores the filtered conversation list when cleared", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", searchRuntime());
    const input = await screen.findByLabelText("Search chats or 0.0.x");
    await user.type(input, "zzzz-no-hit");
    expect(await screen.findByText("No matching chats, channels, or wallets.")).toBeInTheDocument();
    await user.clear(input);
    const list = await screen.findByRole("navigation", { name: "Conversations" });
    expect(within(list).getByRole("link", { name: "You" })).toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "Crew" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All" })).toBeInTheDocument();
    expect(screen.queryByText("No matching chats, channels, or wallets.")).not.toBeInTheDocument();
  });
  it("shows the resolved wallet profile picture in a WALLETS search row when the explore row has no avatar", async () => {
    const user = userEvent.setup();
    const runtime = searchRuntime();
    runtime.profileProviders = [
      {
        id: "hashpack",
        walletName: "HashPack",
        async getProfile(accountId: string) {
          if (accountId === "0.0.9690555") {
            return {
              accountId,
              displayName: "wunno.hbar",
              avatarUrl: "https://cdn.example/wunno-ape.png",
              bio: null,
              sourceWallet: "HashPack",
            };
          }
          return null;
        },
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        const wallet = {
          account: "0.0.9690555",
          onGram: true,
          handle: "wunno.hbar",
          avatarUrl: null,
          hbarBalanceTinybar: "250000000",
          nftTokenIds: [],
          lastActiveAt: null,
          indexedAt: "2026-12-27T00:00:01Z",
        };
        if (url.pathname.includes("/v1/explore/wallets/")) return Response.json({ wallet });
        if (url.pathname === "/v1/explore/wallets") {
          return Response.json({ items: [wallet], nextCursor: null });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/chats/0.0.1234", runtime);
    await user.type(await screen.findByLabelText("Search chats or 0.0.x"), "0.0.9690555");
    const wallets = await screen.findByRole("region", { name: "WALLETS" });
    await waitFor(() => {
      const img = wallets.querySelector<HTMLImageElement>("img.avatar");
      expect(img).not.toBeNull();
      expect(img).toHaveAttribute("src", "https://cdn.example/wunno-ape.png");
    });
    expect(within(wallets).getByText("wunno.ħ")).toBeInTheDocument();
    expect(wallets.querySelector(".verified-mark.gold")).not.toBeNull();
  });
});
