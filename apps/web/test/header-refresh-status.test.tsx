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

/** On mobile, Refresh and the auth status live in the top-left ••• menu; open it first. */
async function openMobileMoreMenu() {
  const more = document.querySelector<HTMLButtonElement>(".mobile-more-btn");
  if (more && more.getAttribute("aria-expanded") !== "true") {
    await userEvent.click(more);
  }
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

  it("moves Refresh and the signed-in status into the mobile ••• menu", async () => {
    stubViewport(true);
    signIn();
    renderApp("/chats", composerRuntime());
    const user = userEvent.setup();
    const more = await screen.findByRole("button", { name: "More options" });
    expect(document.querySelector(".mobile-header")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh chats" })).toBeNull();
    expect(more).toHaveAttribute("aria-expanded", "false");
    await user.click(more);
    const menu = await screen.findByRole("dialog", { name: "More options" });
    expect(more).toHaveAttribute("aria-expanded", "true");
    const refresh = within(menu).getByRole("button", { name: "Refresh chats" });
    expect(refresh).toHaveAttribute("aria-busy", "false");
    expect(within(menu).getByTestId("header-auth-status")).toHaveAttribute("data-auth", "signed-in");
    expect(document.querySelector(".mobile-settings-btn")).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "More options" })).toBeNull();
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
    expect(within(header).getByRole("button", { name: "New chat" })).toBeInTheDocument();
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
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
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
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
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
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
    restore.mockClear();
    await user.click(refresh);
    await waitFor(() => expect(restore).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    expect(poll).not.toHaveBeenCalled();
  });

  it("styles a compact icon button, GPU spin, and reduced-motion fallback", () => {
    expect(css).toMatch(/\.icon-btn:not\(\.new-chat-search-close\),[\s\S]*?width:\s*var\(--button-icon-size\);[\s\S]*?height:\s*var\(--button-icon-size\);/);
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
      const status = (await openMobileMoreMenu(), await screen.findByTestId("header-auth-status"));
      expect(status).toHaveAttribute("data-auth", "signed-in");
      expect(status).toHaveAccessibleName(/Signed in as .*0\.0\.1234/);
      expect(status.querySelector(".auth-status-dot")).not.toBeNull();
      expect(status.textContent).toContain("0.0.1234");
    });

    it(`shows a Signed out pill linking to /connect on ${label}`, async () => {
      stubViewport(mobile);
      renderApp("/chats", composerRuntime());
      const status = (await openMobileMoreMenu(), await screen.findByTestId("header-auth-status"));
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
    await openMobileMoreMenu();
    await screen.findByTestId("header-auth-status");
    expect(screen.queryByTestId("signed-out-chats")).toBeNull();
  });
});

function defer<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const bubble = (from: string, text: string) =>
  ({ id: `m-${from}-${text}`, from, text, sentAt: "2026-12-28T00:00:00Z" }) as never;

const requestsFor = (id: string, account: string) =>
  ({
    friends: [],
    incoming: [{ id, fromAccount: "0.0.9999", toAccount: account, introMessage: `${id} intro` }],
    outgoing: [],
  }) as never;

const threadTexts = () =>
  Object.fromEntries(
    Object.entries(useSession.getState().threads).map(([k, v]) => [k, v.map((m) => m.text)]),
  );

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

// Mobile list view: desktop /chats redirects into the self thread, whose own
// ChatsPage polling writes threads independently of the header Refresh button.
describe("refresh does not write stale state after the session changes (B1)", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    stubViewport(true);
  });

  it("logout mid-refresh does not write the logged-out account's threads, Saved Notes, or friend requests back", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1111" }));
    const runtime = composerRuntime();
    const gate = defer<void>();
    vi.spyOn(runtime.chat, "pollInbox").mockImplementation(async () => {
      await gate.promise;
      return [];
    });
    vi.spyOn(runtime.chat, "loadThread").mockImplementation(async (peer: string) => [
      bubble(peer, `A-secret from ${peer}`),
    ]);
    vi.spyOn(runtime.chat, "refreshFriendRequests").mockResolvedValue(
      requestsFor("fr-A", "0.0.1111"),
    );
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));

    await act(async () => {
      runtime.chat.disconnect();
      useSession.getState().reset();
    });

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    await settle();

    const state = useSession.getState();
    expect(state.session).toBeNull();
    expect(state.threads).toEqual({});
    expect(state.friendRequests.incoming).toEqual([]);
  });

  it("wallet A to B switch mid-refresh does not add A's Saved Notes/threads to B or overwrite B's friend requests", async () => {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1111" }));
    const runtime = composerRuntime();
    const gate = defer<void>();
    vi.spyOn(runtime.chat, "pollInbox").mockImplementation(async () => {
      await gate.promise;
      return [];
    });
    vi.spyOn(runtime.chat, "loadThread").mockImplementation(async (peer: string) => [
      bubble(peer, `msg ${peer}`),
    ]);
    vi.spyOn(runtime.chat, "refreshFriendRequests").mockResolvedValue(
      requestsFor("fr-A", "0.0.1111"),
    );
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));

    await act(async () => {
      useSession.getState().reset();
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.2222" }));
      useSession.getState().setThread("0.0.3333", [bubble("0.0.3333", "B dm")]);
      useSession.getState().setFriendRequests(requestsFor("fr-B", "0.0.2222"));
    });

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    await settle();

    const state = useSession.getState();
    expect(state.session?.accountId).toBe("0.0.2222");
    expect(state.threads["0.0.1111"]).toBeUndefined();
    expect(threadTexts()["0.0.3333"]).toEqual(["B dm"]);
    expect(state.friendRequests.incoming.map((r) => r.id)).toEqual(["fr-B"]);
  });

  it("login during a signed-out restore refresh does not overwrite the newly logged-in session", async () => {
    const runtime = composerRuntime();
    const gate = defer<ReturnType<typeof createMemorySession> | null>();
    let holdRestore = false;
    // App's own mount-time restore resolves immediately; only the Refresh restore is held.
    vi.spyOn(runtime.connector, "restore").mockImplementation(() =>
      holdRestore ? gate.promise : Promise.resolve(null),
    );
    const ensure = vi.spyOn(runtime.chat, "ensureReady");
    renderApp("/chats", runtime);
    const user = userEvent.setup();
    const refresh = (await openMobileMoreMenu(), await screen.findByRole("button", { name: "Refresh chats" }));
    await settle();
    holdRestore = true;
    await user.click(refresh);
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "true"));

    await act(async () => {
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.2222" }));
      useSession.getState().setThread("0.0.3333", [bubble("0.0.3333", "B dm")]);
    });
    ensure.mockClear();

    await act(async () => {
      gate.resolve(createMemorySession({ accountId: "0.0.1111" }));
    });
    await waitFor(() => expect(refresh).toHaveAttribute("aria-busy", "false"));
    await settle();

    const state = useSession.getState();
    expect(state.session?.accountId).toBe("0.0.2222");
    expect(state.threads["0.0.1111"]).toBeUndefined();
    expect(threadTexts()["0.0.3333"]).toEqual(["B dm"]);
    expect(ensure).not.toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "0.0.1111" }),
    );
  });
});
