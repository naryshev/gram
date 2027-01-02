import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { filterSettingsSearch } from "../src/pages/SettingsPage.js";
import {
  badgeNotificationsEnabled,
  gramSettingsKey,
  readGramSettings,
  writeGramSettings,
} from "../src/lib/gram-settings.js";
import { clearChatCache, listChatCaches } from "../src/lib/chat-storage.js";
import { useSignedInWallets } from "../src/lib/signed-in-wallets.js";
import { writeStoredTokens } from "../src/lib/api-session.js";
import { clearAccountLocalData, readStoredAccounts, upsertStoredAccount } from "../src/lib/multi-account.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { MemoryRouter } from "react-router";
import { useSession } from "../src/state/session.js";
import { renderHook } from "@testing-library/react";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const additionalWallet = vi.hoisted(() => ({
  connect: vi.fn(),
}));

vi.mock("../src/adapters/wallet-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/adapters/wallet-connect.js")>();
  return {
    ...actual,
    connectAdditionalWallet: () => additionalWallet.connect(),
    openHashPackForAdditionalPairing: () => false,
  };
});

function makeJwt(expSeconds: number): string {
  const enc = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ exp: expSeconds })}.sig`;
}

const A = "0.0.1234";
const B = "0.0.5678";

describe("iOS Settings", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });

  it("persists settings per account under gram-settings:<account>", () => {
    writeGramSettings(A, { enterToSend: false });
    expect(gramSettingsKey(A)).toBe("gram-settings:" + A);
    expect(JSON.parse(localStorage.getItem("gram-settings:" + A)!).enterToSend).toBe(false);
    expect(readGramSettings(A).enterToSend).toBe(false);
    expect(readGramSettings(B).enterToSend).toBe(true);
  });

  it("filters settings search across pages and shows the page path", async () => {
    const hits = filterSettingsSearch("theme");
    expect(hits.map((hit) => hit.label)).toContain("Theme");
    expect(hits.find((hit) => hit.label === "Theme")?.path).toEqual(["Settings", "Chats"]);
    expect(filterSettingsSearch("")).toEqual([]);

    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    renderApp("/settings");
    await user.type(screen.getByRole("searchbox", { name: "Search settings" }), "upload");
    const results = screen.getByRole("list", { name: "Settings search results" });
    const link = within(results).getByRole("link", { name: /Upload quality/ });
    expect(link).toHaveAttribute("href", "/settings/storage#upload-quality");
    expect(within(link).getByText("Settings › Storage and data")).toBeInTheDocument();
    await user.click(link);
    expect(await screen.findByRole("heading", { level: 1, name: "Storage and data" })).toBeInTheDocument();
  });

  it("gates unread badges with the notification toggles", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    useSession.getState().openThread(B);
    useSession.getState().appendMessage(B, { from: B, text: "hi" });
    renderApp("/settings/notifications");
    const toggle = await screen.findByRole("switch", { name: "Show notifications" , hidden: true }).catch(() => null);
    const toggles = screen.getAllByRole("switch", { name: "Show notifications" });
    expect(toggles).toHaveLength(2);
    expect(badgeNotificationsEnabled(A, B)).toBe(true);
    await user.click(toggles[0]!);
    expect(toggles[0]).toHaveAttribute("aria-checked", "false");
    expect(readGramSettings(A).messageNotifications).toBe(false);
    expect(badgeNotificationsEnabled(A, B)).toBe(false);
    expect(badgeNotificationsEnabled(A, "group:g1")).toBe(true);
    await user.click(toggles[1]!);
    expect(badgeNotificationsEnabled(A, "group:g1")).toBe(false);
    void toggle;
  });

  it("shows storage usage from a mocked estimate and clears one chat after confirm", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "storage", {
      configurable: true,
      value: { estimate: vi.fn(async () => ({ usage: 5 * 1024 * 1024, quota: 100 * 1024 * 1024 })) },
    });
    localStorage.setItem(
      "gram-bubbles:" + A,
      JSON.stringify({ [B]: [{ from: B, text: "hello" }], "0.0.9": [{ from: "0.0.9", text: "keep" }] }),
    );
    localStorage.setItem("gram-bubbles:" + B, JSON.stringify({ [A]: [{ from: A, text: "other account" }] }));
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    renderApp("/settings/storage/manage");
    expect(await screen.findByText("5.0 MB", { selector: "b" })).toBeInTheDocument();
    expect(screen.getByText("95 MB", { selector: "b" })).toBeInTheDocument();
    expect(screen.getByRole("meter", { name: "Storage used" })).toHaveAttribute("aria-valuenow", String(5 * 1024 * 1024));

    await user.click(screen.getByRole("button", { name: "Clear " + B }));
    expect(listChatCaches(A).some((entry) => entry.threadKey === B)).toBe(true);
    await user.click(screen.getByRole("button", { name: "Clear chat" }));
    await waitFor(() => expect(listChatCaches(A).some((entry) => entry.threadKey === B)).toBe(false));
    expect(listChatCaches(A).some((entry) => entry.threadKey === "0.0.9")).toBe(true);
    expect(localStorage.getItem("gram-bubbles:" + B)).toContain("other account");
  });

  it("clears a chat cache only for the given account", () => {
    localStorage.setItem("gram-bubbles:" + A, JSON.stringify({ [B]: [{ from: B, text: "x" }] }));
    localStorage.setItem("gram-bubbles:" + B, JSON.stringify({ [A]: [{ from: A, text: "y" }] }));
    expect(clearChatCache(A, B)).toBe(true);
    expect(JSON.parse(localStorage.getItem("gram-bubbles:" + A)!)).toEqual({});
    expect(localStorage.getItem("gram-bubbles:" + B)).toContain("y");
  });

  it("switches the theme from Chats settings", async () => {
    const user = userEvent.setup();
    renderApp("/settings/chats");
    await user.click(screen.getByRole("radio", { name: "Dark" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(localStorage.getItem("gram-theme")).toBe("dark");
    await user.click(screen.getByRole("radio", { name: "System" }));
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
  });

  it("stops Enter from sending on desktop when Enter to send is off", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("min-width: 768px"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    const runtime = composerRuntime();
    renderApp("/chats/" + B, runtime);
    const input = await screen.findByRole("textbox", { name: /message/i });
    await user.type(input, "hello");
    const form = input.closest("form")!;
    const submit = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener("submit", submit);

    writeGramSettings(A, { enterToSend: false });
    await user.keyboard("{Enter}");
    expect(submit).not.toHaveBeenCalled();

    writeGramSettings(A, { enterToSend: true });
    await user.keyboard("{Enter}");
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("lists every signed-in wallet on the Account page with Switch, Sign out and Add account", async () => {
    const user = userEvent.setup();
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const pastExp = Math.floor(Date.now() / 1000) - 60;
    writeStoredTokens(A, { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    writeStoredTokens(B, { access: makeJwt(futureExp), refresh: makeJwt(pastExp) });
    upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "alice.hbar", walletName: "HashPack" });
    upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "bob.hbar" });
    useSession.getState().setSession(createMemorySession({ accountId: A, walletName: "HashPack" }));

    const runtime = composerRuntime();
    runtime.chat.detachAccount = vi.fn();
    runtime.chat.signOutAccount = vi.fn(async (id: string) => clearAccountLocalData(id));
    const addAccountConnect = vi.fn(async () => createMemorySession({ accountId: "0.0.9999" }));
    additionalWallet.connect = addAccountConnect;
    runtime.connector.connect = addAccountConnect;

    const { result } = renderHook(() => useSignedInWallets(), {
      wrapper: ({ children }) => (
        <RuntimeProvider runtime={runtime}>
          <MemoryRouter>{children}</MemoryRouter>
        </RuntimeProvider>
      ),
    });
    expect(result.current.multiAccount).toBe(true);
    expect(result.current.accounts.map((a) => [a.accountId, a.status, a.isActive])).toEqual([
      [A, "signed-in", true],
      [B, "needs-sign-in", false],
    ]);

    renderApp("/settings/account", runtime);
    const list = await screen.findByText("Signed-in wallets");
    const group = list.closest("section") ?? list.parentElement!.parentElement!;
    expect(within(group as HTMLElement).getByText("alice.ħ")).toBeInTheDocument();
    expect(within(group as HTMLElement).getByText("bob.ħ")).toBeInTheDocument();
    expect(within(group as HTMLElement).getByText("Active").closest(".ios-wallet-row")).toHaveClass("is-active-wallet");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Sign out" })).toHaveLength(2);
    expect(screen.queryByText("Account switching arrives with multi-account support.")).not.toBeInTheDocument();

    // Add account opens the wallet connector.
    await user.click(screen.getByRole("button", { name: "Add account" }));
    await waitFor(() => expect(addAccountConnect).toHaveBeenCalled());
  });

  it("switches accounts from the Settings Account page", async () => {
    const user = userEvent.setup();
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    writeStoredTokens(A, { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    writeStoredTokens(B, { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "alice.hbar" });
    upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "bob.hbar" });
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    const runtime = composerRuntime();
    runtime.chat.detachAccount = vi.fn();
    renderApp("/settings/account", runtime);
    await screen.findByText("bob.ħ");
    await user.click(screen.getByRole("button", { name: "Switch" }));
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe(B));
    expect(runtime.chat.detachAccount).toHaveBeenCalled();
  });

  it("signs out one account from the Settings Account page and keeps the other", async () => {
    const user = userEvent.setup();
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    writeStoredTokens(A, { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    writeStoredTokens(B, { access: makeJwt(futureExp), refresh: makeJwt(futureExp) });
    upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "alice.hbar" });
    upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "bob.hbar" });
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    const runtime = composerRuntime();
    runtime.chat.signOutAccount = vi.fn(async (id: string) => clearAccountLocalData(id));
    renderApp("/settings/account", runtime);
    const bobRow = (await screen.findByText("bob.ħ")).closest(".ios-wallet-row") as HTMLElement;
    await user.click(within(bobRow).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(runtime.chat.signOutAccount).toHaveBeenCalledWith(B));
    await waitFor(() => expect(screen.queryByText("bob.ħ")).not.toBeInTheDocument());
    expect(screen.getByText("alice.ħ")).toBeInTheDocument();
    expect(useSession.getState().session?.accountId).toBe(A);
    expect(readStoredAccounts().map((a) => a.accountId)).toEqual([A]);
  });

  it("renders message menu actions with inline SVG icons", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: A }));
    useSession.getState().openThread(B);
    useSession.getState().appendMessage(B, { from: B, text: "Hello from Gram" });
    renderApp("/chats/" + B);
    const bubble = (await screen.findAllByText("Hello from Gram")).map((node) => node.closest(".bubble")).find(Boolean)!;
    const row = bubble.closest(".message-row")!;
    const trigger = row.querySelector<HTMLButtonElement>(".message-actions");
    if (trigger) await user.click(trigger);
    else {
      const { fireEvent } = await import("@testing-library/react");
      fireEvent.contextMenu(bubble);
    }
    const copy = await waitFor(() => {
      const node = document.querySelector('[data-action="copy"]');
      if (!node) throw new Error("menu not open");
      return node;
    });
    expect(copy.querySelector("svg.gram-icon")).not.toBeNull();
    expect(copy.textContent).not.toContain("⧉");
    for (const item of document.querySelectorAll(".cmp-item")) {
      expect(item.querySelector("svg")).not.toBeNull();
    }
  });
});
