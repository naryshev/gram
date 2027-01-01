import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { upsertStoredAccount } from "../src/lib/multi-account.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const here = dirname(fileURLToPath(import.meta.url));
const A = "0.0.1234";
const B = "0.0.5678";

function viewport(mobile: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: mobile && query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

beforeEach(() => {
  useSession.getState().reset();
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("null", { status: 404 })),
  );
  upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "alice.hbar" });
  upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "bob.hbar" });
  useSession.getState().setSession(createMemorySession({ accountId: A }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("UI-33 Chats header order", () => {
  it("puts a borderless notification bell between the desktop title and refresh", async () => {
    viewport(false);
    renderApp("/chats", composerRuntime());
    await waitFor(() => expect(document.querySelector(".chat-list-header")).not.toBeNull());
    const left = document.querySelector<HTMLElement>(".chat-list-header-left")!;
    const bell = await within(left).findByRole("button", { name: /^Notifications/ });
    const children = Array.from(left.children);
    expect(children[0]).toBe(within(left).getByRole("heading", { level: 1, name: "Chats" }));
    expect(children[1]).toContainElement(bell);
    expect(children[2]).toBe(within(left).getByRole("button", { name: "Refresh chats" }));
    expect(children).toHaveLength(3);

    const css = readFileSync(join(here, "../src/styles/app.css"), "utf8");
    expect(css).toMatch(
      /\.chat-list-header \.chat-list-header-left \.notif-bell \{[^{}]*border: 0;[^{}]*background: transparent;[^{}]*box-shadow: none;/,
    );
  });

  it("puts the mobile menu and bell on the top row and New chat beside the Chats title", async () => {
    viewport(true);
    renderApp("/chats", composerRuntime());
    const list = await screen.findByTestId("chats-list-scroll");
    const pane = document.querySelector<HTMLElement>(".mobile-chats-pane")!;
    const top = pane.querySelector<HTMLElement>(".mobile-chats-topbar")!;
    const titleRow = pane.querySelector<HTMLElement>(".mobile-chats-title-row")!;
    const bell = await within(top).findByRole("button", { name: /^Notifications/ });

    expect(top.firstElementChild).toContainElement(
      within(top).getByRole("button", { name: "More options" }),
    );
    expect(top.lastElementChild).toContainElement(bell);
    expect(within(top).queryByRole("button", { name: "New chat" })).toBeNull();
    expect(titleRow.firstElementChild).toBe(
      within(titleRow).getByRole("heading", { level: 1, name: "Chats" }),
    );
    expect(titleRow.lastElementChild).toBe(
      within(titleRow).getByRole("button", { name: "New chat" }),
    );
    expect(top.nextElementSibling).toBe(titleRow);
    expect(titleRow.nextElementSibling).toHaveClass("sidebar-search");
    expect(list).not.toContainElement(titleRow);
  });
});

describe("UI-33 Settings wallet status", () => {
  it("shows a dotted signed-in status and keeps the active wallet marked", async () => {
    viewport(false);
    renderApp("/settings/account", composerRuntime());
    const title = await screen.findByText("Signed-in wallets");
    const group = title.closest("section") as HTMLElement;
    const rows = Array.from(group.querySelectorAll<HTMLElement>(".ios-wallet-row"));
    expect(rows).toHaveLength(2);
    const active = rows.find((row) => row.classList.contains("is-active-wallet"))!;
    expect(within(active).getByText("Active")).toBeInTheDocument();
    const signedIn = within(active).getByText("Signed in");
    expect(signedIn).toHaveClass("signed-in");
    expect(signedIn.querySelector(".ios-wallet-status-dot")).not.toBeNull();
    for (const row of rows) {
      const signOut = within(row).getByRole("button", { name: "Sign out" });
      expect(signOut).toHaveClass("ios-wallet-signout", "ios-inline-danger");
      if (row !== active) {
        expect(within(row).getByText("Needs to sign again")).toHaveClass("needs-resign");
        expect(within(row).queryByText("Signed in")).toBeNull();
      }
    }
  });
});
