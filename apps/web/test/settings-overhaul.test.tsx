import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { MISSING_DIRECTORY_NOTICE } from "../src/lib/config.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const appCss = readFileSync(join(rootDir, "src/styles/app.css"), "utf8");

function settingsPage(): HTMLElement {
  const page = document.querySelector<HTMLElement>(".settings-page");
  if (!page) throw new Error("settings page container missing");
  return page;
}

function cardByHeading(name: string): HTMLElement {
  const heading = within(settingsPage()).getByRole("heading", { name });
  const card = heading.closest<HTMLElement>("section.card");
  if (!card) throw new Error(`card for ${name} missing`);
  return card;
}

describe("Settings overhaul", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("wraps Account, Appearance, Devices, and Data & Network in a spaced .settings-page", () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp("/settings");
    const page = settingsPage();
    const headings = within(page)
      .getAllByRole("heading", { level: 2 })
      .map((node) => node.textContent);
    expect(headings).toEqual(["Account", "Appearance", "Devices", "Data & Network"]);
    expect(within(page).getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    expect(appCss).toMatch(/\.settings-page\s*\{[^}]*display:\s*grid;[^}]*gap:\s*20px;/);
    expect(appCss).toMatch(/@media \(max-width: 767px\)\s*\{\s*\.settings-page\s*\{\s*gap:\s*16px;/);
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
    const account = cardByHeading("Account");
    expect(within(account).getByText("0.0.1234")).toBeInTheDocument();
    expect(within(account).getByText("daniel.hbar")).toBeInTheDocument();
    expect(within(account).getByRole("button", { name: "Log out" })).toBeEnabled();
    expect(within(account).queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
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
    const account = cardByHeading("Account");
    expect(await within(account).findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(within(account).getByRole("status")).toHaveTextContent("logged out");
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
    const account = cardByHeading("Account");
    expect(await within(account).findByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(within(account).getByRole("status")).toHaveTextContent("logged out");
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

    const account = cardByHeading("Account");
    await user.click(within(account).getByRole("button", { name: "Log in" }));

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

    const account = cardByHeading("Account");
    expect(within(account).queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
    const login = within(account).getByRole("link", { name: "Log in" });
    expect(login).toHaveAttribute("href", "/connect");
    expect(within(account).getByRole("alert")).toHaveTextContent(/WalletConnect is not configured/);
    await user.click(login);
    expect(await screen.findByRole("heading", { name: "Connect a Hedera wallet" })).toBeInTheDocument();
  });

  it("preserves the directory notice gate in Data & Network", () => {
    const runtime = { ...composerRuntime(), directoryTopic: null, apiUrl: null };
    renderApp("/settings", runtime);
    expect(within(cardByHeading("Data & Network")).getByText(MISSING_DIRECTORY_NOTICE)).toBeInTheDocument();
  });

  it("hides the directory notice when the relay API is configured", () => {
    const runtime = { ...composerRuntime(), directoryTopic: null, apiUrl: "https://api.example" };
    renderApp("/settings", runtime);
    expect(screen.queryByText(MISSING_DIRECTORY_NOTICE)).not.toBeInTheDocument();
  });

  it("offers a mobile Back to chats link to /chats", async () => {
    const user = userEvent.setup();
    renderApp("/settings");
    const back = within(settingsPage()).getByRole("link", { name: "Back to chats", hidden: true });
    expect(back).toHaveAttribute("href", "/chats");
    expect(appCss).toMatch(/\.settings-back\s*\{\s*display:\s*none;/);
    expect(appCss).toMatch(/\.settings-back\s*\{\s*display:\s*inline-flex;/);
    await user.click(back);
    await waitFor(() => expect(document.querySelector(".settings-page")).not.toBeInTheDocument());
  });
  it("keeps a comfortable mobile horizontal gutter on .settings-page and aligns Back with the title", () => {
    renderApp("/settings");
    const page = settingsPage();
    const titleRow = page.querySelector(".settings-title-row");
    expect(titleRow).not.toBeNull();
    expect(titleRow?.querySelector(".settings-back")).not.toBeNull();
    expect(titleRow?.querySelector("h1")?.textContent).toBe("Settings");
    expect(page.querySelector(".settings-header > .settings-lede")).not.toBeNull();
    const mobile = appCss;
    expect(mobile).toMatch(
      /\.settings-page\s*\{[^}]*padding-inline-start:\s*max\(16px,\s*env\(safe-area-inset-left\)\);/,
    );
    expect(mobile).toMatch(
      /\.settings-page\s*\{[^}]*padding-inline-end:\s*max\(16px,\s*env\(safe-area-inset-right\)\);/,
    );
    expect(mobile).toMatch(/\.settings-title-row\s*\{[^}]*align-items:\s*center;/);
  });
});
