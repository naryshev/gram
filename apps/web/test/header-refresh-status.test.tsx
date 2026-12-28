import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

function stubViewport(mobile: boolean) {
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

function signIn() {
  useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
}

describe("header refresh button", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders beside the Settings gear in the mobile header", async () => {
    stubViewport(true);
    signIn();
    renderApp("/chats", composerRuntime());
    const header = await waitFor(() => {
      const el = document.querySelector(".mobile-header");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    const refresh = within(header).getByRole("button", { name: "Refresh chats" });
    const settings = within(header).getByRole("link", { name: "Settings" });
    expect(refresh.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(refresh).toHaveAttribute("aria-busy", "false");
  });

  it("renders in the desktop chat-list header beside New chat", async () => {
    stubViewport(false);
    signIn();
    renderApp("/chats", composerRuntime());
    const header = await waitFor(() => {
      const el = document.querySelector(".chat-list-header");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(within(header).getByRole("button", { name: "Refresh chats" })).toBeInTheDocument();
    expect(within(header).getByRole("link", { name: "New chat" })).toBeInTheDocument();
    expect(document.querySelector(".mobile-header")).toBeNull();
  });

  it("refreshes inbox, friend requests, and threads, and shows then clears busy state", async () => {
    stubViewport(false);
    signIn();
    const runtime = composerRuntime();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const poll = vi.spyOn(runtime.chat, "pollInbox").mockImplementation(async () => {
      await gate;
      return [];
    });
    const friends = vi.spyOn(runtime.chat, "refreshFriendRequests");
    const ensure = vi.spyOn(runtime.chat, "ensureReady");
    const load = vi.spyOn(runtime.chat, "loadThread");
    renderApp("/chats", runtime);

    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    await user.click(refresh);

    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveClass("is-refreshing");
    expect(poll).toHaveBeenCalled();

    await act(async () => {
      release();
    });

    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    expect(refresh).not.toBeDisabled();
    expect(refresh).not.toHaveClass("is-refreshing");
    expect(ensure).toHaveBeenCalled();
    expect(friends).toHaveBeenCalled();
    expect(load).toHaveBeenCalledWith("0.0.1234");
    await waitFor(() =>
      expect(document.querySelector(".refresh-live")).toHaveTextContent("Chats refreshed"),
    );
  });

  it("reports an error status when refresh fails and re-enables the button", async () => {
    stubViewport(true);
    signIn();
    const runtime = composerRuntime();
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    // Fail only the manual refresh, not the page's background polling.
    vi.spyOn(runtime.chat, "pollInbox").mockRejectedValueOnce(new Error("offline"));
    await user.click(refresh);
    await waitFor(() =>
      expect(document.querySelector(".refresh-live")).toHaveTextContent(/Couldn't refresh/),
    );
    expect(refresh).not.toBeDisabled();
  });

  it("re-checks the wallet session when signed out", async () => {
    stubViewport(true);
    const runtime = composerRuntime();
    const restore = vi.spyOn(runtime.connector, "restore");
    const poll = vi.spyOn(runtime.chat, "pollInbox");
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh chats" });
    restore.mockClear();
    await user.click(refresh);
    await waitFor(() => expect(restore).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    expect(poll).not.toHaveBeenCalled();
  });

  it("styles a 44px tap target, GPU spin, and reduced-motion fallback", () => {
    expect(css).toMatch(/\.icon-btn \{[^}]*width:\s*44px;[^}]*height:\s*44px;/);
    expect(css).toMatch(/@keyframes refresh-spin \{\s*to \{\s*transform: rotate\(360deg\);/);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.refresh-btn\.is-refreshing \.refresh-btn-icon \{\s*animation: none !important;/,
    );
  });
});

describe("header signed-in / signed-out status", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  for (const mobile of [true, false]) {
    const label = mobile ? "mobile" : "desktop";

    it(`shows a signed-in indicator with the wallet account on ${label}`, async () => {
      stubViewport(mobile);
      signIn();
      renderApp("/chats", composerRuntime());
      const status = await screen.findByTestId("header-auth-status");
      expect(status).toHaveAttribute("data-auth", "signed-in");
      expect(status).toHaveAccessibleName(/Signed in as .*0\.0\.1234/);
      expect(status.querySelector(".auth-status-dot")).not.toBeNull();
      expect(status.textContent).toContain("0.0.1234");
    });

    it(`shows a Signed out pill linking to /connect on ${label}`, async () => {
      stubViewport(mobile);
      renderApp("/chats", composerRuntime());
      const status = await screen.findByTestId("header-auth-status");
      expect(status).toHaveAttribute("data-auth", "signed-out");
      expect(status.tagName).toBe("A");
      expect(status).toHaveAttribute("href", "/connect");
      expect(status).toHaveAccessibleName("Signed out. Connect wallet");
      expect(status).toHaveTextContent("Signed out");
    });
  }

  it("shows a signed-out Chats empty state with a Connect wallet CTA to /connect", async () => {
    stubViewport(true);
    renderApp("/chats", composerRuntime());
    const empty = await screen.findByTestId("signed-out-chats");
    expect(within(empty).getByText("You're signed out")).toBeInTheDocument();
    const cta = within(empty).getByRole("link", { name: "Connect wallet" });
    expect(cta).toHaveAttribute("href", "/connect");
    expect(screen.queryByText("Connect a wallet to open Saved Notes, DMs, and groups.")).toBeNull();
  });

  it("does not show the signed-out empty state when signed in", async () => {
    stubViewport(false);
    signIn();
    renderApp("/chats", composerRuntime());
    await screen.findByTestId("header-auth-status");
    expect(screen.queryByTestId("signed-out-chats")).toBeNull();
  });
});
