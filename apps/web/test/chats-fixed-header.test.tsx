import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileChatsList } from "../src/components/MobileChatsList.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

function touch(el: HTMLElement, type: string, x: number, y: number) {
  const t = { clientX: x, clientY: y, identifier: 0, target: el };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", {
    value: type === "touchend" || type === "touchcancel" ? [] : [t],
  });
  Object.defineProperty(event, "changedTouches", { value: [t] });
  act(() => {
    el.dispatchEvent(event);
  });
}

function deepPull(el: HTMLElement) {
  touch(el, "touchstart", 100, 100);
  touch(el, "touchmove", 100, 200);
  touch(el, "touchmove", 100, 330);
}

function renderList(onRefresh: () => Promise<unknown>) {
  return render(
    <MobileChatsList refreshing={false} onRefresh={onRefresh}>
      <div className="sidebar-scroll">
        <nav aria-label="Conversations">Chat</nav>
      </div>
    </MobileChatsList>,
  );
}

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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("mobile chats list pull-to-refresh", () => {
  it("shows nothing at rest and reveals a bare outline spinner while pulling", () => {
    renderList(async () => undefined);
    const el = screen.getByTestId("chats-list-scroll");
    expect(screen.queryByTestId("chats-pull-indicator")).toBeNull();

    touch(el, "touchstart", 100, 100);
    touch(el, "touchmove", 100, 140);
    const indicator = screen.getByTestId("chats-pull-indicator");
    expect(el).toContainElement(indicator);
    expect(indicator.querySelector("svg path")).toHaveAttribute("fill", "none");
    expect(indicator.querySelector("button")).toBeNull();
    const first = Number.parseFloat(indicator.querySelector("svg")!.style.rotate);
    touch(el, "touchmove", 100, 200);
    const second = Number.parseFloat(indicator.querySelector("svg")!.style.rotate);
    expect(second).toBeGreaterThan(first);
    expect(el.querySelector<HTMLElement>(".chats-list-content")!.style.translate).not.toBe("0 0px");
  });

  it("spins until the refresh resolves, then slides back up and disappears", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const onRefresh = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
    );
    renderList(onRefresh);
    const el = screen.getByTestId("chats-list-scroll");
    deepPull(el);
    touch(el, "touchend", 100, 330);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(el).toHaveAttribute("data-pull-state", "refreshing");
    expect(screen.getByTestId("chats-pull-indicator").querySelector("svg")).toHaveClass(
      "is-spinning",
    );

    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(el).toHaveAttribute("data-pull-state", "refreshing");

    await act(async () => {
      resolve();
      await Promise.resolve();
    });
    expect(el).toHaveAttribute("data-pull-state", "returning");
    expect(el.querySelector<HTMLElement>(".chats-list-content")!.style.translate).toBe("0px");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(el).toHaveAttribute("data-pull-state", "idle");
    expect(screen.queryByTestId("chats-pull-indicator")).toBeNull();
  });

  it("hides immediately after a failed refresh when reduced motion is preferred", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    renderList(async () => {
      throw new Error("offline");
    });
    const el = screen.getByTestId("chats-list-scroll");
    deepPull(el);
    touch(el, "touchend", 100, 330);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el).toHaveAttribute("data-pull-state", "idle");
    expect(screen.queryByTestId("chats-pull-indicator")).toBeNull();
  });

  it("does not refresh when the touch is cancelled", () => {
    const onRefresh = vi.fn(async () => undefined);
    renderList(onRefresh);
    const el = screen.getByTestId("chats-list-scroll");
    deepPull(el);
    touch(el, "touchcancel", 100, 330);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});

describe("fixed mobile chats header", () => {
  it("scrolls only the list below the top bar, title, search and filters", async () => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    stubViewport(true);
    renderApp("/chats", composerRuntime());

    const list = await screen.findByTestId("chats-list-scroll");
    const pane = document.querySelector<HTMLElement>(".mobile-chats-pane")!;
    for (const selector of [
      ".mobile-chats-topbar",
      ".mobile-chats-title",
      ".sidebar-search",
      ".filter-pills",
    ]) {
      const control = pane.querySelector(selector);
      expect(control, selector).not.toBeNull();
      expect(list).not.toContainElement(control as HTMLElement);
    }
    expect(list.querySelector(".sidebar-scroll")).not.toBeNull();
    const bell = await screen.findByRole("button", { name: /^Notifications/ });
    expect(pane.querySelector(".mobile-chats-topbar")).toContainElement(bell);
    expect(list).not.toContainElement(bell);
    act(() => {
      bell.click();
    });
    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeInTheDocument();
    expect(document.querySelector(".mobile-chats-compact-title")).toBeNull();
    expect(screen.queryByTestId("chats-pull-indicator")).toBeNull();

    list.scrollTop = 200;
    act(() => {
      list.dispatchEvent(new Event("scroll"));
    });
    expect(pane).not.toHaveClass("is-collapsed");
    expect(pane.style.getPropertyValue("--chats-collapse")).toBe("");

    expect(css).not.toContain("--chats-collapse");
    expect(css).toMatch(
      /\.mobile-chats-pane \.chat-list-pane > \.chats-list-scroll \{[\s\S]*?overflow-y: auto;[\s\S]*?overscroll-behavior: contain;/,
    );
  });

  it("keeps the desktop header refresh button and no mobile list wrapper", async () => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    stubViewport(false);
    renderApp("/chats", composerRuntime());
    await waitFor(() => expect(document.querySelector(".chat-list-header")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Refresh chats" })).toBeInTheDocument();
    expect(screen.queryByTestId("chats-list-scroll")).toBeNull();
  });
});
