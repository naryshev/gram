import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const tokens = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/tokens.css"),
  "utf8",
);

describe("compact buttons and Chats header", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("places notifications and refresh beside the title and groups the account pill with New chat", async () => {
    renderApp("/chats", composerRuntime());
    await screen.findByRole("group", { name: "Chat filters" });
    const header = document.querySelector(".chat-list-header") as HTMLElement;
    const title = within(header).getByRole("heading", { name: "Chats" });
    const refresh = within(header).getByRole("button", { name: "Refresh chats" });
    const bell = await within(header).findByRole("button", { name: /^Notifications/ });
    expect(title.nextElementSibling).toContainElement(bell);
    expect(title.nextElementSibling?.nextElementSibling).toBe(refresh);

    const account = await within(header).findByTestId("header-auth-status");
    const plus = within(header).getByRole("button", { name: "New chat" });
    const actions = plus.parentElement as HTMLElement;
    expect(actions).toHaveClass("chat-list-header-actions");
    expect(actions.contains(account)).toBe(true);
    expect(actions.contains(refresh)).toBe(false);
    const accountGroup = actions.querySelector(".desktop-account-menu");
    expect(accountGroup?.nextElementSibling).toBe(plus);
    expect(actions.lastElementChild).toBe(plus);
  });

  it("defines the shared button tokens", () => {
    for (const name of [
      "--button-target-min",
      "--button-target-touch",
      "--button-icon-size-sm",
      "--button-icon-size",
      "--button-icon-size-lg",
      "--button-icon-glyph",
      "--button-height",
      "--button-height-sm",
      "--button-pill-height",
      "--button-padding",
      "--button-padding-sm",
      "--button-padding-touch",
      "--button-pill-padding",
      "--button-radius",
      "--button-radius-icon",
      "--button-radius-sm",
      "--button-gap",
      "--button-gap-icon",
      "--button-font-size",
      "--button-hover-bg",
      "--button-active-bg",
      "--button-hover-filter",
      "--button-focus-ring",
    ]) {
      expect(tokens).toMatch(new RegExp(name + ":\\s*[^;\\s][^;]*;"));
    }
  });
});
