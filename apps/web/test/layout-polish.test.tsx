import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

function desktopBlock(source: string): string {
  const match = source.match(/@media \(min-width: 768px\) \{([\s\S]*?)\n\}/);
  return match?.[1] ?? source;
}

describe("desktop viewport fit and header pill", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("locks the desktop shell to 100dvh with no outer overflow", () => {
    const desktop = desktopBlock(css);
    expect(css).toMatch(/box-sizing:\s*border-box/);
    expect(desktop).toMatch(/height:\s*100dvh/);
    expect(desktop).toMatch(/overflow:\s*hidden/);
    expect(desktop).toMatch(/min-height:\s*0/);
    expect(css).not.toMatch(/\.chat-list-pane \{[^}]*min-height:\s*calc\(100vh - 64px\)/);
    expect(css).not.toMatch(/\.inspector-card \{[^}]*min-height:\s*calc\(100vh - 64px\)/);
  });

  it("keeps Home pane internals scrollable and Connect center content scrollable", () => {
    expect(css).toMatch(/\.sidebar-scroll \{[^}]*overflow:\s*auto/);
    expect(css).toMatch(/\.log \{[^}]*overflow-y:\s*auto/);
    expect(css).toMatch(/\.inspector-scroll \{[^}]*overflow:\s*auto/);
    expect(css).toMatch(/\.inspector-scroll > \* \{[^}]*flex-shrink:\s*0/);
    expect(css).toMatch(/\.inspector-tabs \{[^}]*flex-shrink:\s*0/);
    expect(css).toMatch(/\.group-invite-panel \.invite-copy code \{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.group-invite-panel \.invite-copy code \{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.center-stage \{[^}]*overflow:\s*auto/);
  });

  it("sizes the floating thread header pill to its content", () => {
    expect(css).toMatch(/\.thread-header \{[^}]*width:\s*100%/);
    expect(css).toMatch(/\.thread-header \{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.thread-header \{[^}]*align-self:\s*stretch/);
  });

  it("renders a content-sized thread header on Home, groups, and servers", async () => {
    const home = renderApp("/chats/0.0.1234", composerRuntime());
    const homeHeader = await screen.findByRole("banner");
    expect(homeHeader).toHaveClass("thread-header");
    expect(homeHeader.querySelector(".thread-header-id")).not.toBeNull();
    expect(homeHeader.querySelector(".thread-header-actions")).not.toBeNull();
    home.unmount();

    const group = renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    expect(await screen.findByRole("banner")).toHaveClass("thread-header");
    group.unmount();

    renderApp("/servers/server-1/channel-1", composerRuntime({ kind: "channel" }));
    expect(await screen.findByRole("banner")).toHaveClass("thread-header");
  });

  it("keeps only Settings at the bottom of the left rail", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const rail = await screen.findByRole("navigation", { name: "App" });
    const bottom = rail.querySelector(".icon-rail-bottom");
    expect(bottom?.children).toHaveLength(1);
    expect(bottom?.querySelector('[aria-label="Settings"]')).not.toBeNull();
    expect(screen.queryByTestId("profile-footer")).toBeNull();
    expect(document.querySelector(".app-frame")).not.toBeNull();
    expect(document.querySelector(".split-shell")).not.toBeNull();
  });
});
