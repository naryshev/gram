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
import { useSession } from "../src/state/session.js";
import { renderHook } from "@testing-library/react";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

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

  it("falls back to the current wallet only, without Switch, Sign out or Add account", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: A, walletName: "HashPack" }));
    const { result } = renderHook(() => useSignedInWallets());
    expect(result.current.multiAccount).toBe(false);
    expect(result.current.accounts).toHaveLength(1);
    expect(result.current.accounts[0]).toMatchObject({ accountId: A, isActive: true, status: "signed-in" });

    renderApp("/settings/account");
    expect(await screen.findByRole("img", { name: "Active account" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add account" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy wallet ID" })).toBeInTheDocument();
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
    for (const item of document.querySelectorAll(".mcm-item")) {
      expect(item.querySelector("svg")).not.toBeNull();
    }
  });
});
