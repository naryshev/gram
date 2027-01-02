import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, within } from "@testing-library/react";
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

function stubMobileViewport() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("mobile header navigation, FAB, and swipe parallax", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    stubMobileViewport();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("removes the 3-tab bottom dock completely across all mobile routes", async () => {
    for (const route of ["/chats", "/network", "/settings", "/chats/0.0.5678", "/groups/group-1"]) {
      const view = renderApp(route, composerRuntime({ kind: route.includes("groups") ? "group" : "dm" }));
      await screen.findByRole("main");
      expect(screen.queryByRole("navigation", { name: "App dock" })).not.toBeInTheDocument();
      expect(document.querySelector(".mobile-dock")).toBeNull();
      view.unmount();
    }
  });

  it("replaces the mobile header tabs and Settings gear with the ••• / + row, large title, and tab bar", async () => {
    const user = userEvent.setup();
    renderApp("/chats", composerRuntime());

    const tabbar = await screen.findByRole("navigation", { name: "Mobile navigation" });
    expect(tabbar).toHaveClass("mobile-tabbar");
    expect(document.querySelector(".mobile-header")).toBeNull();
    expect(document.querySelector(".mobile-header-tab")).toBeNull();
    expect(document.querySelector(".mobile-settings-btn")).toBeNull();

    const more = screen.getByRole("button", { name: "More options" });
    const plus = screen.getByRole("button", { name: "New chat" });
    expect(plus).toHaveClass("mobile-new-chat-btn");
    expect(plus).toHaveAttribute("aria-haspopup", "dialog");
    expect(more.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Chats" })).toHaveClass("mobile-chats-title");

    const contacts = within(tabbar).getByRole("link", { name: "Contacts" });
    const chats = within(tabbar).getByRole("link", { name: /Chats/i });
    const you = within(tabbar).getByRole("link", { name: "You" });
    expect(chats).toHaveAttribute("aria-current", "page");
    expect(contacts).not.toHaveAttribute("aria-current");

    await user.click(contacts);
    expect(within(tabbar).getByRole("link", { name: "Contacts" })).toHaveAttribute("aria-current", "page");
    await user.click(within(tabbar).getByRole("link", { name: "You" }));
    expect(within(tabbar).getByRole("link", { name: "You" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(you).toBeInTheDocument();
  });

  it("removes the bottom-right + FAB and keeps the tab bar mounted under threads", async () => {
    const user = userEvent.setup();
    const chats = renderApp("/chats", composerRuntime());
    await screen.findByTestId("mobile-tabbar");
    expect(document.querySelector(".mobile-fab")).toBeNull();
    // Desktop edit pencil header is not rendered on mobile
    expect(document.querySelector(".chat-list-header")).toBeNull();
    await user.click(screen.getByRole("button", { name: "New chat" }));
    expect(await screen.findByRole("dialog", { name: "New chat" })).toBeInTheDocument();
    const tabbar = screen.getByRole("navigation", { name: "Mobile navigation" });
    expect(within(tabbar).getByRole("link", { name: /Chats/i })).toHaveAttribute(
      "aria-current",
      "page",
    );
    chats.unmount();

    const dm = renderApp("/chats/0.0.5678", composerRuntime());
    expect(
      await screen.findByPlaceholderText(
        "Beta — unaudited. Don't use for sensitive information.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New chat" })).not.toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
    const underTabbar = document.querySelector(".mobile-tabbar");
    expect(underTabbar).not.toBeNull();
    expect(underTabbar).toHaveClass("mobile-tabbar-under-thread");
    expect(underTabbar).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();
    dm.unmount();

    const self = renderApp("/chats/0.0.1234", composerRuntime());
    expect(
      await screen.findByPlaceholderText(
        "Beta — unaudited. Don't use for sensitive information.",
      ),
    ).toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
    const selfTabbar = document.querySelector(".mobile-tabbar");
    expect(selfTabbar).not.toBeNull();
    expect(selfTabbar).toHaveClass("mobile-tabbar-under-thread");
    self.unmount();

    const group = renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    expect(
      await screen.findByPlaceholderText(
        "Beta — unaudited. Don't use for sensitive information.",
      ),
    ).toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
    group.unmount();

    renderApp("/settings", composerRuntime());
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
    const settingsBar = screen.getByTestId("mobile-tabbar");
    expect(within(settingsBar).getByRole("link", { name: "You" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("syncs the tab bar and route on horizontal swipe across Contacts | Chats | You", async () => {
    renderApp("/chats", composerRuntime());
    const track = await screen.findByTestId("mobile-swipe-track");
    const connectPane = track.querySelector('[data-pane="connect"]')!;
    const chatsPane = track.querySelector('[data-pane="chats"]')!;
    const youPane = track.querySelector('[data-pane="you"]')!;
    expect([...track.querySelectorAll(".mobile-swipe-pane")].map((p) => p.getAttribute("data-pane"))).toEqual([
      "connect",
      "chats",
      "you",
    ]);
    const tabbar = screen.getByRole("navigation", { name: "Mobile navigation" });

    // Real-time pending highlight during drag without prematurely toggling aria-current
    const changingEvent = new Event("scrollsnapchanging");
    Object.defineProperty(changingEvent, "snapTargetInline", { value: connectPane });
    fireEvent(track, changingEvent);
    expect(within(tabbar).getByRole("link", { name: "Contacts" })).toHaveClass("pending");
    expect(within(tabbar).getByRole("link", { name: /Chats/i })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Settled snap updates active route and aria-current
    const changeEvent = new Event("scrollsnapchange");
    Object.defineProperty(changeEvent, "snapTargetInline", { value: connectPane });
    fireEvent(track, changeEvent);
    expect(within(tabbar).getByRole("link", { name: "Contacts" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const youChange = new Event("scrollsnapchange");
    Object.defineProperty(youChange, "snapTargetInline", { value: youPane });
    fireEvent(track, youChange);
    expect(within(tabbar).getByRole("link", { name: "You" })).toHaveAttribute("aria-current", "page");

    // Scrollend geometric fallback back to Chats (middle pane)
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 390 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, value: 390 });
    fireEvent(track, new Event("scrollend"));
    expect(within(tabbar).getByRole("link", { name: /Chats/i })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(chatsPane).not.toHaveAttribute("aria-hidden", "true");
  });

  it("moves the tab indicator live with the swipe scroll position", async () => {
    renderApp("/chats", composerRuntime());
    const track = await screen.findByTestId("mobile-swipe-track");
    const tabbar = screen.getByTestId("mobile-tabbar");
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 400 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, writable: true, value: 200 });
    fireEvent.scroll(track);
    expect(tabbar.style.getPropertyValue("--tab-progress")).toBe("0.5000");
    Object.defineProperty(track, "scrollLeft", { configurable: true, writable: true, value: 600 });
    fireEvent.scroll(track);
    expect(tabbar.style.getPropertyValue("--tab-progress")).toBe("1.5000");
  });

  it("uses MWG 1.0 scroll-snap, inline view-timeline parallax, safe-area FAB, and reduced-motion safeguards", () => {
    expect(css).not.toMatch(/\.mobile-dock\b/);
    expect(css).toMatch(/\.mobile-swipe-track \{[^}]*scroll-snap-type:\s*x mandatory/);
    expect(css).toMatch(
      /@supports \(\(animation-timeline: view\(\)\) and \(animation-range: entry\)\)/,
    );
    expect(css).toMatch(/view-timeline-axis:\s*inline/);
    expect(css).toMatch(
      /\.mobile-fab \{[^}]*position:\s*fixed[^}]*bottom:\s*calc\(20px \+ env\(safe-area-inset-bottom\)\)/,
    );
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*\.split-shell\.thread-open \{[^}]*padding-bottom:\s*0/,
    );
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*\.split-shell\.thread-open \.chat-stage[\s\S]*height:\s*100%/,
    );
    expect(css).toMatch(
      /\.pane \.composer \{[^}]*padding-bottom:\s*max\([^)]*env\(safe-area-inset-bottom\)/,
    );
  });

  it("renders real Chats and Connect content side-by-side inside the swipe track", async () => {
    const chats = renderApp("/chats", composerRuntime());
    const track = await screen.findByTestId("mobile-swipe-track");
    const chatsPane = track.querySelector('[data-pane="chats"]')!;
    const connectPane = track.querySelector('[data-pane="connect"]')!;
    expect(within(chatsPane as HTMLElement).getByLabelText("Search chats or 0.0.x")).toBeInTheDocument();
    expect(
      within(connectPane as HTMLElement).getByRole("region", { name: "Friends", hidden: true }),
    ).toBeInTheDocument();
    expect(connectPane.querySelector(".center-stage")).not.toBeNull();
    expect(chatsPane.querySelector(".chat-list-pane")).not.toBeNull();
    chats.unmount();

    renderApp("/network", composerRuntime());
    const track2 = await screen.findByTestId("mobile-swipe-track");
    expect(
      within(track2.querySelector('[data-pane="chats"]') as HTMLElement).getByLabelText(
        "Search chats or 0.0.x",
      ),
    ).toBeInTheDocument();
    expect(
      within(track2.querySelector('[data-pane="connect"]') as HTMLElement).getByRole("region", {
        name: "Friends",
      }),
    ).toBeInTheDocument();
  });

  it("keeps both swipe panes visible despite the mobile single-pane display rules", () => {
    expect(css).toMatch(
      /\.split-shell\.mobile-detail \.mobile-swipe-track \.chat-list-pane,\s*\.split-shell:not\(\.mobile-detail\) \.mobile-swipe-track \.center-stage \{\s*display:\s*flex;/,
    );
    const hideChats = css.indexOf(".split-shell.mobile-detail .chat-list-pane {");
    const override = css.indexOf(".split-shell.mobile-detail .mobile-swipe-track .chat-list-pane");
    expect(hideChats).toBeGreaterThan(-1);
    expect(override).toBeGreaterThan(hideChats);
  });
});
