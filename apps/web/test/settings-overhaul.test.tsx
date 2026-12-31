import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const settingsCss = readFileSync(join(rootDir, "src/styles/settings-ios.css"), "utf8");

function settingsPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>(".settings-page");
  if (!page) throw new Error("settings page container missing");
  return page;
}

describe("Settings overhaul (iOS grouped)", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows a large Settings title, search, and grouped rows", () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings");
    const page = settingsPage();
    expect(within(page).getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(within(page).getByRole("searchbox", { name: "Search settings" })).toBeInTheDocument();
    for (const name of ["Linked devices", "Account", "Chats", "Notifications", "Storage and data", "Help"]) {
      expect(within(page).getByRole("link", { name })).toBeInTheDocument();
    }
    expect(within(page).getByRole("button", { name: "Invite a friend" })).toBeInTheDocument();
    expect(within(page).getByRole("button", { name: "Your Gram QR code" })).toBeInTheDocument();
    expect(within(page).queryByText(/Meta|Avatar|Broadcast/)).not.toBeInTheDocument();
    expect(settingsCss).toMatch(/\.ios-group\s*\{[^}]*border-radius:\s*14px;/);
  });

  it("shows the connected 0.0.x account and handle with Log out", () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().setProfile("0.0.1234", {
      accountId: "0.0.1234",
      displayName: "daniel.hbar",
      avatarUrl: null,
      bio: null,
      sourceWallet: "HashPack",
    });
    renderApp("/settings");
    const page = settingsPage();
    expect(within(page).getAllByText("0.0.1234").length).toBeGreaterThan(0);
    expect(within(page).getByText("daniel.ħ")).toBeInTheDocument();
    expect(within(page).getByRole("button", { name: "Log out" })).toBeEnabled();
    expect(within(page).queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
  });

  it("logs out through chat disconnect, session disconnect, and session reset", async () => {
    const user = userEvent.setup();
    const session = createMemorySession({ accountId: "0.0.1234" });
    const sessionDisconnect = vi.spyOn(session, "disconnect");
    const runtime = composerRuntime();
    const chatDisconnect = vi.spyOn(runtime.chat, "disconnect");
    useSession.getState().setSession(session);
    renderApp("/settings", runtime);

    await user.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(chatDisconnect).toHaveBeenCalledTimes(1);
    expect(sessionDisconnect).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getAllByRole("status").some((node) => node.textContent?.includes("logged out"))).toBe(true);
  });

  it("still logs out cleanly when the wallet disconnect throws", async () => {
    const user = userEvent.setup();
    const session = createMemorySession({ accountId: "0.0.1234" });
    vi.spyOn(session, "disconnect").mockRejectedValue(new Error("Wallet refused to disconnect."));
    const runtime = composerRuntime();
    const chatDisconnect = vi.spyOn(runtime.chat, "disconnect");
    useSession.getState().setSession(session);
    renderApp("/settings", runtime);

    await user.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(chatDisconnect).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("button", { name: "Log in" })).toBeInTheDocument();
  });

  it("logs in from Settings through the WalletConnect connector", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    const next = createMemorySession({ accountId: "0.0.4321" });
    const connect = vi.fn(async () => next);
    runtime.connector.connect = connect;
    const ensureReady = vi.spyOn(runtime.chat, "ensureReady");
    const openSelf = vi.spyOn(runtime.chat, "openSelf");
    renderApp("/settings", runtime);

    await user.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() => expect(useSession.getState().session?.accountId).toBe("0.0.4321"));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(ensureReady).toHaveBeenCalled();
    expect(openSelf).toHaveBeenCalled();
  });

  it("shows a login error inline when the wallet connection fails", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    runtime.connector.connect = vi.fn(async () => {
      throw new Error("User rejected the request.");
    });
    renderApp("/settings", runtime);

    await user.click(screen.getByRole("button", { name: "Log in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("User rejected the request.");
    expect(useSession.getState().session).toBeNull();
  });

  it("guides signed-out users to /connect when WalletConnect is not configured", async () => {
    const user = userEvent.setup();
    const runtime = { ...composerRuntime(), projectId: null };
    renderApp("/settings", runtime);

    expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
    const login = screen.getByRole("link", { name: "Log in" });
    expect(login).toHaveAttribute("href", "/connect");
    expect(screen.getByRole("alert")).toHaveTextContent(/WalletConnect is not configured/);
    await user.click(login);
    expect(await screen.findByRole("heading", { name: "Connect a Hedera wallet" })).toBeInTheDocument();
  });

  it("opens subpages with a back control to Settings", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings/notifications");
    expect(await screen.findByRole("heading", { level: 1, name: "Notifications" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to Settings" })).toBeInTheDocument();
  });

  it("keeps a comfortable horizontal gutter on the settings pages", () => {
    expect(settingsCss).toMatch(/\.ios-settings\s*\{[^}]*padding:\s*12px 16px 32px;/);
  });
});
