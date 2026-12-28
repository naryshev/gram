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

  it("renders inline Chats | Connect header switcher and top-right Settings gear on mobile", async () => {
    const user = userEvent.setup();
    renderApp("/chats", composerRuntime());

    const mobileNav = await screen.findByRole("navigation", { name: "Mobile navigation" });
    const chatsTab = within(mobileNav).getByRole("link", { name: /Chats/i });
    const connectTab = within(mobileNav).getByRole("link", { name: "Connect" });
    expect(chatsTab).toHaveAttribute("aria-current", "page");
    expect(connectTab).not.toHaveAttribute("aria-current");

    const header = mobileNav.closest("header")!;
    const settingsLink = within(header).getByRole("link", { name: "Settings" });
    expect(settingsLink).toHaveAttribute("href", "/settings");

    await user.click(connectTab);
    expect(within(mobileNav).getByRole("link", { name: "Connect" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(mobileNav).getByRole("link", { name: /Chats/i })).not.toHaveAttribute(
      "aria-current",
    );

    await user.click(settingsLink);
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(within(header).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("shows the bottom-right + FAB on mobile list view and hides it inside threads and Settings", async () => {
    const user = userEvent.setup();
    const chats = renderApp("/chats", composerRuntime());
    const fab = await screen.findByRole("link", { name: "New chat" });
    expect(fab).toHaveClass("mobile-fab");
    expect(fab).toHaveAttribute("href", "/network");
    // Desktop edit pencil header is not rendered on mobile
    expect(document.querySelector(".chat-list-header")).toBeNull();
    await user.click(fab);
    expect(
      within(screen.getByRole("navigation", { name: "Mobile navigation" })).getByRole("link", {
        name: "Connect",
      }),
    ).toHaveAttribute("aria-current", "page");
    chats.unmount();

    const dm = renderApp("/chats/0.0.5678", composerRuntime());
    expect(
      await screen.findByPlaceholderText(
        "Beta — unaudited. Don't use for sensitive information.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "New chat" })).not.toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
    expect(document.querySelector(".mobile-header")).toBeNull();
    expect(screen.queryByTestId("mobile-swipe-track")).not.toBeInTheDocument();
    dm.unmount();

    const self = renderApp("/chats/0.0.1234", composerRuntime());
    expect(
      await screen.findByPlaceholderText(
        "Beta — unaudited. Don't use for sensitive information.",
      ),
    ).toBeInTheDocument();
    expect(document.querySelector(".mobile-fab")).toBeNull();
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
  });

  it("syncs Chats | Connect header and route on horizontal swipe (scrollsnapchange & scrollend fallback)", async () => {
    renderApp("/chats", composerRuntime());
    const track = await screen.findByTestId("mobile-swipe-track");
    const connectPane = track.querySelector('[data-pane="connect"]')!;
    const chatsPane = track.querySelector('[data-pane="chats"]')!;
    const mobileNav = screen.getByRole("navigation", { name: "Mobile navigation" });

    // Real-time pending highlight during drag without prematurely toggling aria-current
    const changingEvent = new Event("scrollsnapchanging");
    Object.defineProperty(changingEvent, "snapTargetInline", { value: connectPane });
    fireEvent(track, changingEvent);
    expect(within(mobileNav).getByRole("link", { name: "Connect" })).toHaveClass("pending");
    expect(within(mobileNav).getByRole("link", { name: /Chats/i })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Settled snap updates active route and aria-current
    const changeEvent = new Event("scrollsnapchange");
    Object.defineProperty(changeEvent, "snapTargetInline", { value: connectPane });
    fireEvent(track, changeEvent);
    expect(within(mobileNav).getByRole("link", { name: "Connect" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // Scrollend geometric fallback back to Chats
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 390 });
    Object.defineProperty(track, "scrollLeft", { configurable: true, value: 0 });
    fireEvent(track, new Event("scrollend"));
    expect(within(mobileNav).getByRole("link", { name: /Chats/i })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(chatsPane).not.toHaveAttribute("aria-hidden", "true");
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
