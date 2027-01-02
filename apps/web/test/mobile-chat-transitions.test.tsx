import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

function stubViewport({
  mobile = true,
  reducedMotion = false,
}: {
  mobile?: boolean;
  reducedMotion?: boolean;
} = {}) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches:
      (mobile && query.includes("max-width: 767px")) ||
      (reducedMotion && query.includes("prefers-reduced-motion: reduce")),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function makePointerInit(
  overrides: Partial<PointerEventInit> & { clientX: number; clientY: number },
): PointerEventInit {
  return {
    pointerId: 1,
    pointerType: "touch",
    isPrimary: true,
    bubbles: true,
    cancelable: true,
    ...overrides,
  };
}

describe("mobile iOS-style chat thread transitions and swipe-back", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.5678");
    stubViewport({ mobile: true, reducedMotion: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("animates push-in when opening a thread from Chats and keeps Chats mounted & inert underneath", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    renderApp("/chats", composerRuntime());
    const track = await screen.findByTestId("mobile-swipe-track");
    const peerLink = within(track).getByRole("link", { name: "0.0.5678" });

    fireEvent.click(peerLink);

    const shell = document.querySelector(".split-shell")!;
    expect(shell).toHaveClass("thread-open", "thread-phase-entering");
    expect(shell).toHaveAttribute("data-thread-phase", "entering");

    // Underlying Chats list stays mounted, aria-hidden, and inert beneath the scrim & overlay.
    const underlay = document.querySelector(".mobile-swipe-stage.mobile-thread-underlay");
    expect(underlay).not.toBeNull();
    expect(underlay).toHaveAttribute("aria-hidden", "true");
    expect(underlay).toHaveAttribute("inert");
    expect(document.querySelector(".mobile-thread-scrim")).not.toBeNull();
    expect(document.querySelector(".center-stage.mobile-thread-overlay")).not.toBeNull();

    // Flush the double rAF to settle into the open phase.
    act(() => {
      const first = rafQueue.shift();
      first?.(16);
      const second = rafQueue.shift();
      second?.(32);
    });

    expect(shell).toHaveClass("thread-phase-open");
    expect(shell).toHaveAttribute("data-thread-phase", "open");
  });

  it("slides out smoothly on < Back tap and navigates to /chats after transitionend", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    const backLink = await screen.findByRole("link", { name: "Back to chats" });
    const shell = document.querySelector(".split-shell")!;
    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;

    expect(shell).toHaveClass("thread-phase-open");

    fireEvent.click(backLink);

    // Still on the thread while sliding out; no instant hard cut.
    expect(shell).toHaveClass("thread-phase-exiting");
    expect(shell).toHaveAttribute("data-thread-phase", "exiting");
    // The list stays mounted underneath while the thread slides out.
    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();

    // Firing transitionend for transform completes the route pop to /chats.
    const endEvent = new Event("transitionend", { bubbles: true });
    Object.defineProperty(endEvent, "propertyName", { value: "transform" });
    fireEvent(overlay, endEvent);

    expect(await screen.findByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("completes < Back navigation via fallback timeout if transitionend does not fire", async () => {
    renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    const backLink = await screen.findByRole("link", { name: "Back to chats" });

    vi.useFakeTimers();
    fireEvent.click(backLink);

    const shell = document.querySelector(".split-shell")!;
    expect(shell).toHaveClass("thread-phase-exiting");

    // Second click while exiting is ignored (no double navigation).
    fireEvent.click(backLink);

    act(() => {
      vi.advanceTimersByTime(340);
    });

    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("supports interactive finger-following swipe-right back past threshold and navigates to /chats", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    await screen.findByRole("link", { name: "Back to chats" });

    const shell = document.querySelector(".split-shell")!;
    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;
    const underlay = document.querySelector(".mobile-swipe-stage.mobile-thread-underlay") as HTMLElement;
    const scrim = document.querySelector(".mobile-thread-scrim") as HTMLElement;
    Object.defineProperty(overlay, "clientWidth", { configurable: true, value: 400 });

    vi.useFakeTimers();

    fireEvent.pointerDown(overlay, makePointerInit({ clientX: 20, clientY: 200 }));
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 180, clientY: 205 }));

    expect(shell).toHaveClass("thread-phase-dragging");
    expect(overlay.style.transform).toMatch(/^translate3d\(160px,\s*0(px)?,\s*0(px)?\)$/);
    expect(underlay.style.transform).toMatch(/^translate3d\(-18(?:\.0*)?%,\s*0(px)?,\s*0(px)?\)$/);
    expect(Number(scrim.style.opacity)).toBeCloseTo(0.6, 2);

    // Release at 160px / 400px = 40% (> 32% threshold) -> commit slide-out.
    fireEvent.pointerUp(overlay, makePointerInit({ clientX: 180, clientY: 205 }));

    expect(shell).toHaveClass("thread-phase-exiting");
    expect(overlay.style.transform).toBe("");

    act(() => {
      vi.advanceTimersByTime(340);
    });

    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("commits swipe-back on a fast rightward flick even below 32% width", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    await screen.findByRole("link", { name: "Back to chats" });

    const shell = document.querySelector(".split-shell")!;
    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;
    Object.defineProperty(overlay, "clientWidth", { configurable: true, value: 400 });

    vi.useFakeTimers();
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    fireEvent.pointerDown(overlay, makePointerInit({ clientX: 20, clientY: 200 }));
    now = 1020;
    // 60px in 20ms = 3.0 px/ms (>= 0.45 px/ms), only 15% of 400px width.
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 80, clientY: 202 }));
    fireEvent.pointerUp(overlay, makePointerInit({ clientX: 80, clientY: 202 }));

    expect(shell).toHaveClass("thread-phase-exiting");

    act(() => {
      vi.advanceTimersByTime(340);
    });
    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("cancels and springs back without navigating when released below threshold", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    await screen.findByRole("link", { name: "Back to chats" });

    const shell = document.querySelector(".split-shell")!;
    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;
    const underlay = document.querySelector(".mobile-swipe-stage.mobile-thread-underlay") as HTMLElement;
    Object.defineProperty(overlay, "clientWidth", { configurable: true, value: 400 });

    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);

    fireEvent.pointerDown(overlay, makePointerInit({ clientX: 20, clientY: 200 }));
    now = 1500;
    // 80px in 500ms = 0.16 px/ms (< 0.45) and 20% width (< 32%).
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 100, clientY: 205 }));
    expect(shell).toHaveClass("thread-phase-dragging");

    fireEvent.pointerUp(overlay, makePointerInit({ clientX: 100, clientY: 205 }));

    expect(shell).toHaveClass("thread-phase-open");
    expect(overlay.style.transform).toBe("");
    expect(underlay.style.transform).toBe("");
    expect(screen.getByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("ignores vertical scroll gestures and drags starting inside the message composer", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    const composer = await screen.findByPlaceholderText(
      "Beta — unaudited. Don't use for sensitive information.",
    );

    const shell = document.querySelector(".split-shell")!;
    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;

    // Vertical scroll gesture should never enter dragging phase.
    fireEvent.pointerDown(overlay, makePointerInit({ clientX: 100, clientY: 300 }));
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 112, clientY: 220 }));
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 260, clientY: 210 }));
    expect(shell).toHaveClass("thread-phase-open");
    expect(overlay.style.transform).toBe("");
    fireEvent.pointerUp(overlay, makePointerInit({ clientX: 260, clientY: 210 }));

    // Drag starting inside the composer textarea should also be ignored.
    fireEvent.pointerDown(composer, makePointerInit({ clientX: 20, clientY: 600 }));
    fireEvent.pointerMove(composer, makePointerInit({ clientX: 220, clientY: 602 }));
    expect(shell).toHaveClass("thread-phase-open");
    fireEvent.pointerUp(composer, makePointerInit({ clientX: 220, clientY: 602 }));
  });

  it("respects prefers-reduced-motion: reduce by navigating immediately without slide animations", async () => {
    stubViewport({ mobile: true, reducedMotion: true });
    renderApp("/chats", composerRuntime());

    const track = await screen.findByTestId("mobile-swipe-track");
    fireEvent.click(within(track).getByRole("link", { name: "0.0.5678" }));

    const shell = document.querySelector(".split-shell")!;
    expect(shell).toHaveClass("thread-phase-open");
    expect(shell).not.toHaveClass("thread-phase-entering");

    const backLink = await screen.findByRole("link", { name: "Back to chats" });
    fireEvent.click(backLink);

    // Immediate navigation back to Chats without waiting on transitionend or timers.
    expect(await screen.findByTestId("mobile-swipe-track")).toBeInTheDocument();
  });

  it("leaves desktop split view untouched without mobile overlay or inert underlay", async () => {
    stubViewport({ mobile: false, reducedMotion: false });
    renderApp("/chats/0.0.5678", composerRuntime());

    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    const chatList = document.querySelector(".chat-list-pane")!;
    expect(chatList).not.toHaveClass("mobile-thread-underlay");
    expect(chatList).not.toHaveAttribute("aria-hidden");
    expect(chatList).not.toHaveAttribute("inert");
    expect(document.querySelector(".mobile-thread-scrim")).toBeNull();
    expect(document.querySelector(".mobile-thread-overlay")).toBeNull();
  });

  it("releases compositor hints after a mobile thread settles", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    await screen.findByRole("link", { name: "Back to chats" });

    const overlay = document.querySelector(".center-stage.mobile-thread-overlay") as HTMLElement;
    const underlay = document.querySelector(".mobile-swipe-stage.mobile-thread-underlay") as HTMLElement;
    const scrim = document.querySelector(".mobile-thread-scrim") as HTMLElement;
    expect(overlay.style.willChange).toBe("auto");
    expect(underlay.style.willChange).toBe("auto");
    expect(scrim.style.willChange).toBe("auto");

    vi.useFakeTimers();
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    fireEvent.pointerDown(overlay, makePointerInit({ clientX: 20, clientY: 200 }));
    now = 1500;
    fireEvent.pointerMove(overlay, makePointerInit({ clientX: 60, clientY: 202 }));
    expect(overlay.style.willChange).toBe("transform");
    expect(underlay.style.willChange).toBe("transform");
    expect(scrim.style.willChange).toBe("opacity");

    fireEvent.pointerUp(overlay, makePointerInit({ clientX: 60, clientY: 202 }));
    expect(document.querySelector(".split-shell")).toHaveClass("thread-phase-open");
    expect(overlay.style.willChange).toBe("transform");

    const endEvent = new Event("transitionend", { bubbles: true });
    Object.defineProperty(endEvent, "propertyName", { value: "transform" });
    fireEvent(overlay, endEvent);
    expect(overlay.style.willChange).toBe("auto");
    expect(underlay.style.willChange).toBe("auto");
    expect(scrim.style.willChange).toBe("auto");
  });

  it("uses GPU-composited transforms, crisp easing, pan-y touch-action, and reduced-motion CSS guards", () => {
    expect(css).toMatch(
      /\.split-shell\.mobile-detail\.thread-open \.mobile-swipe-stage\.mobile-thread-underlay\s*\{[^}]*transform:\s*translate3d\(-30%,\s*0,\s*0\)/,
    );
    expect(css).toMatch(
      /\.split-shell\.thread-open \.center-stage\.mobile-thread-overlay\s*\{[^}]*touch-action:\s*pan-y/,
    );
    expect(css).toMatch(
      /\.split-shell\.thread-open \.center-stage\.mobile-thread-overlay\s*\{[^}]*transition:\s*transform 280ms cubic-bezier\(0\.22,\s*1,\s*0\.36,\s*1\)/,
    );
    const overlayRule = css.match(
      /\.split-shell\.thread-open \.center-stage\.mobile-thread-overlay\s*\{([^}]*)\}/,
    )?.[1];
    expect(overlayRule).toMatch(/background:\s*var\(--canvas\);/);
    expect(overlayRule).not.toContain("var(--bg)");
    expect(overlayRule).toMatch(/will-change:\s*auto;/);
    expect(css).not.toContain("var(--bg)");
    expect(css).toMatch(
      /@media \(max-width: 767px\) and \(prefers-reduced-motion: reduce\)/,
    );
  });

  it("keeps the list header, search, filters and tab bar rendered while a thread is open", async () => {
    renderApp("/chats", composerRuntime());
    const listTitle = await screen.findByRole("heading", { level: 1, name: "Chats" });
    expect(listTitle).toHaveClass("mobile-chats-title");
    const listPane = listTitle.closest(".mobile-swipe-pane-inner");
    expect(listPane).not.toBeNull();

    const track = await screen.findByTestId("mobile-swipe-track");
    fireEvent.click(within(track).getByRole("link", { name: "0.0.5678" }));

    const shell = document.querySelector(".split-shell")!;
    expect(shell).toHaveClass("thread-open");

    const underlay = document.querySelector(".mobile-swipe-stage.mobile-thread-underlay");
    expect(underlay).not.toBeNull();
    const title = underlay!.querySelector(".mobile-chats-title");
    expect(title).not.toBeNull();
    expect(title).toHaveTextContent("Chats");
    expect(underlay!.querySelector(".mobile-chats-topbar")).not.toBeNull();
    expect(underlay!.querySelector(".mobile-more-btn, [aria-label='More'], [aria-label='More options']")).not.toBeNull();
    expect(underlay!.querySelector(".mobile-new-chat-btn")).not.toBeNull();
    expect(underlay!.querySelector(".sidebar-search")).not.toBeNull();
    expect(underlay!.querySelector(".filter-pills")).not.toBeNull();
    // Same list node stays mounted rather than being swapped for a thread-open layout.
    expect(title!.closest(".mobile-swipe-pane-inner")).toBe(listPane);

    const tabbar = document.querySelector(".mobile-tabbar");
    expect(tabbar).not.toBeNull();
    expect(tabbar).toHaveClass("mobile-tabbar-under-thread");
  });
});
