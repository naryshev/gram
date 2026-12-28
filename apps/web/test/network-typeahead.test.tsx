import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { listFriends } from "../src/lib/friends.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const maya = {
  account: "0.0.5678",
  onGram: true,
  handle: "maya.hbar",
  avatarUrl: null,
  hbarBalanceTinybar: "250000000",
  nftTokenIds: [],
  lastActiveAt: null,
  indexedAt: "2026-12-27T00:00:01Z",
};
const quiet = {
  ...maya,
  account: "0.0.8888",
  onGram: false,
  handle: null,
  hbarBalanceTinybar: "100000000",
};

function apiRuntime() {
  const runtime = composerRuntime();
  runtime.apiUrl = "https://gram.test";
  runtime.chat.lookupWallet = async (raw: string) => ({
    accountId: raw,
    found: true,
    tinybars: 250_000_000n,
    hbar: "2.5",
    keyType: "ED25519",
    gramDeviceActive: raw === "0.0.5678" || raw === "0.0.1234",
    inboxTopic: "0.0.89",
    status:
      raw === "0.0.5678" || raw === "0.0.1234"
        ? `${raw} has an active Gram device.`
        : `${raw} has no active Gram device yet.`,
  });
  return runtime;
}

function directoryFetch(extra?: (url: URL) => Response | Promise<Response> | null) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "https://gram.test");
    const custom = extra?.(url);
    if (custom) return custom;
    if (url.pathname.startsWith("/v1/explore/wallets/")) {
      const key = decodeURIComponent(url.pathname.split("/").pop() ?? "");
      if (key === "0.0.5678" || key === "maya.hbar" || key === "maya") {
        return Response.json({ wallet: maya });
      }
      if (key === "0.0.8888") return Response.json({ wallet: quiet });
      return new Response("missing", { status: 404 });
    }
    if (url.pathname === "/v1/explore/wallets") {
      void init;
      return Response.json({ items: [maya, quiet], nextCursor: null });
    }
    return new Response("null", { status: 404 });
  });
}

describe("Network page: Friends first and wallet type-ahead", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    localStorage.clear();
    vi.stubGlobal("fetch", directoryFetch());
  });

  it("orders Friends, Wallet discovery, then New group chat", async () => {
    renderApp("/network", apiRuntime());
    const friends = await screen.findByRole("region", { name: "Friends" });
    const discovery = screen.getByRole("region", { name: "Wallet discovery" });
    const group = screen.getByRole("heading", { name: "New group chat" }).closest("section")!;
    expect(friends.compareDocumentPosition(discovery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(discovery.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows a condensed empty search with no wallet wall until typing", async () => {
    const fetchImpl = directoryFetch();
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/network", apiRuntime());
    const input = await screen.findByLabelText("Search wallets");
    expect(input).toHaveAttribute("placeholder", "Search wallets by 0.0.x or name.hbar…");
    expect(screen.getByText(/Suggestions appear as you type/)).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Wallet suggestions" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Wallet 0\.0\./)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear query" })).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(
      fetchImpl.mock.calls.some(([input]) => String(input).includes("/v1/explore/wallets")),
    ).toBe(false);
  });

  it("shows debounced live suggestions as the user types", async () => {
    const user = userEvent.setup();
    const fetchImpl = directoryFetch();
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/network", apiRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "maya");
    expect(screen.queryByLabelText("Wallet 0.0.5678")).not.toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Wallet suggestions" });
    const row = within(list).getByLabelText("Wallet 0.0.5678");
    expect(row).toHaveTextContent("maya");
    expect(row).toHaveTextContent("2.5 ℏ");
    expect(row.querySelector(".verified-mark.gold")).not.toBeNull();
    expect(within(row).getByRole("button", { name: "Message" })).toBeInTheDocument();
    expect(within(list).queryByLabelText("Wallet 0.0.8888")).not.toBeInTheDocument();
    const listCalls = fetchImpl.mock.calls.filter(([input]) => {
      const url = new URL(String(input), "https://gram.test");
      return url.pathname === "/v1/explore/wallets";
    });
    expect(listCalls.length).toBe(1);
  });

  it("aborts stale in-flight suggestion requests so outdated results never render", async () => {
    const user = userEvent.setup();
    const signals: { q: string; signal: AbortSignal }[] = [];
    let releaseSlow: (() => void) | null = null;
    vi.stubGlobal(
      "fetch",
      directoryFetch((url) => {
        if (url.pathname === "/v1/explore/wallets" && url.searchParams.get("q") === "zz") {
          return new Promise<Response>((resolve) => {
            releaseSlow = () => resolve(Response.json({ items: [quiet], nextCursor: null }));
          });
        }
        return null;
      }),
    );
    const base = globalThis.fetch as ReturnType<typeof directoryFetch>;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "https://gram.test");
        if (init?.signal) signals.push({ q: url.searchParams.get("q") ?? url.pathname, signal: init.signal });
        return base(input, init);
      }),
    );
    renderApp("/network", apiRuntime());
    const input = await screen.findByLabelText("Search wallets");
    await user.type(input, "zz");
    await waitFor(() => expect(signals.some((s) => s.q === "zz")).toBe(true));
    await user.clear(input);
    await user.type(input, "maya");
    expect(await screen.findByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
    expect(signals.filter((s) => s.q === "zz").every((s) => s.signal.aborted)).toBe(true);
    (releaseSlow as (() => void) | null)?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByLabelText("Wallet 0.0.8888")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
  });

  it("rejects 0x addresses inline without a network request", async () => {
    const user = userEvent.setup();
    const fetchImpl = directoryFetch();
    vi.stubGlobal("fetch", fetchImpl);
    renderApp("/network", apiRuntime());
    await user.type(
      await screen.findByLabelText("Search wallets"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(
      fetchImpl.mock.calls.some(([input]) => String(input).includes("/v1/explore/wallets")),
    ).toBe(false);
  });

  it("clears the query and suggestions with the × button", async () => {
    const user = userEvent.setup();
    renderApp("/network", apiRuntime());
    const input = await screen.findByLabelText("Search wallets");
    await user.type(input, "maya");
    expect(await screen.findByLabelText("Wallet 0.0.5678")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear query" }));
    expect(input).toHaveValue("");
    expect(screen.queryByLabelText("Wallet 0.0.5678")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear query" })).not.toBeInTheDocument();
    expect(screen.getByText(/Suggestions appear as you type/)).toBeInTheDocument();
  });

  it("opens the Profile Card from a suggestion avatar/name", async () => {
    const user = userEvent.setup();
    renderApp("/network", apiRuntime());
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.5678");
    const row = await screen.findByLabelText("Wallet 0.0.5678");
    await user.click(within(row).getByRole("button", { name: /open profile for/i }));
    expect(await screen.findByRole("dialog", { name: /profile/i })).toHaveTextContent("0.0.5678");
  });

  it("messages on-Gram suggestions, invites others, and toggles Add Friend", async () => {
    const user = userEvent.setup();
    const runtime = apiRuntime();
    const openPeer = vi.fn(async (peer: string) => ({
      topicId: "0.0.8001",
      status: `Opened a mainnet thread with ${peer}.`,
    }));
    runtime.chat.openPeer = openPeer;
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderApp("/network", runtime);

    const input = await screen.findByLabelText("Search wallets");
    await user.type(input, "0.0.");
    const mayaRow = await screen.findByLabelText("Wallet 0.0.5678");
    const quietRow = screen.getByLabelText("Wallet 0.0.8888");
    expect(within(quietRow).getByRole("button", { name: "Invite" })).toBeInTheDocument();
    await user.click(within(quietRow).getByRole("button", { name: "Invite" }));
    expect(writeText).toHaveBeenCalled();

    const add = within(mayaRow).getByRole("button", { name: /^Add .* as friend$/ });
    expect(add).toHaveAttribute("aria-pressed", "false");
    await user.click(add);
    const remove = within(mayaRow).getByRole("button", { name: /^Remove .* from friends$/ });
    expect(remove).toHaveAttribute("aria-pressed", "true");
    expect(listFriends("0.0.1234").map((f) => f.accountId)).toContain("0.0.5678");
    const friends = screen.getByRole("region", { name: "Friends" });
    expect(within(friends).getByLabelText(/Open profile for/)).toBeInTheDocument();

    await user.click(within(mayaRow).getByRole("button", { name: "Message" }));
    await waitFor(() => expect(openPeer).toHaveBeenCalledWith("0.0.5678"));
  });

  it("falls back to Mirror Node for 0.0.x when the API URL is unset", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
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
    await user.type(await screen.findByLabelText("Search wallets"), "0.0.4242");
    expect(await screen.findByLabelText("Wallet 0.0.4242")).toBeInTheDocument();
    expect(lookupWallet).toHaveBeenCalledWith("0.0.4242");
  });
});
