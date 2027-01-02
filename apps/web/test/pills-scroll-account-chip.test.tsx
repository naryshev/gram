import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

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

async function start(mobile = false) {
  stubViewport(mobile);
  renderApp("/chats", composerRuntime());
  const row = await screen.findByRole("group", { name: "Chat filters" });
  return { row, user: userEvent.setup() };
}

function mockPointer(row: HTMLElement, type: string, x: number, target: Element = row) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0 });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    pointerType: { value: "mouse" },
  });
  fireEvent(target, event);
  return row;
}

describe("scrollable chat filters and desktop header", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  for (const mobile of [false, true]) {
    it(`shows the remaining filters without Unread on ${mobile ? "mobile" : "desktop"}`, async () => {
      const { row } = await start(mobile);
      expect(within(row).queryByRole("button", { name: "Unread" })).toBeNull();
      expect(
        within(row)
          .getAllByRole("button")
          .map((button) => button.textContent),
      ).toEqual(["All", "Friends", "Groups", "Communities", "Requests"]);
    });

    it(`scrolls with the wheel and toggles edge fades on ${mobile ? "mobile" : "desktop"}`, async () => {
      const { row } = await start(mobile);
      Object.defineProperties(row, {
        clientWidth: { configurable: true, value: 300 },
        scrollWidth: { configurable: true, value: 500 },
      });
      fireEvent.scroll(row);
      expect(row).not.toHaveClass("fade-left");
      expect(row).toHaveClass("fade-right");

      const wheel = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
      fireEvent(row, wheel);
      expect(row.scrollLeft).toBe(100);
      expect(wheel.defaultPrevented).toBe(true);
      expect(row).toHaveClass("fade-left", "fade-right");

      fireEvent.wheel(row, { deltaY: 500 });
      expect(row.scrollLeft).toBe(200);
      expect(row).toHaveClass("fade-left");
      expect(row).not.toHaveClass("fade-right");

      row.scrollLeft = 0;
      fireEvent.scroll(row);
      expect(row).not.toHaveClass("fade-left");

      Object.defineProperty(row, "scrollWidth", { configurable: true, value: 300 });
      fireEvent(window, new Event("resize"));
      expect(row).not.toHaveClass("fade-left");
      expect(row).not.toHaveClass("fade-right");
      const idle = new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true });
      fireEvent(row, idle);
      expect(idle.defaultPrevented).toBe(false);
    });
  }

  it("scrolls by dragging without selecting, while a plain click selects a pill", async () => {
    const { row, user } = await start();
    Object.defineProperties(row, {
      clientWidth: { configurable: true, value: 300 },
      scrollWidth: { configurable: true, value: 500 },
    });
    const friends = within(row).getByRole("button", { name: "Friends" });
    mockPointer(row, "pointerdown", 150, friends);
    mockPointer(row, "pointermove", 70, friends);
    mockPointer(row, "pointerup", 70, friends);
    fireEvent.click(friends, { detail: 1 });
    expect(row.scrollLeft).toBe(80);
    expect(friends).toHaveAttribute("aria-pressed", "false");

    await user.click(friends);
    expect(friends).toHaveAttribute("aria-pressed", "true");
  });

  it("scrolls the selected pill into view", async () => {
    const { row, user } = await start();
    Object.defineProperties(row, {
      clientWidth: { configurable: true, value: 300 },
      scrollWidth: { configurable: true, value: 500 },
    });
    await user.click(within(row).getByRole("button", { name: "Requests" }));
    expect(row.scrollLeft).toBe(200);
    await user.click(within(row).getByRole("button", { name: "All" }));
    expect(row.scrollLeft).toBe(0);
  });

  it("opens the desktop account dropdown from the chip and closes it with Escape or outside click", async () => {
    const { user } = await start();
    const header = document.querySelector(".chat-list-header") as HTMLElement;
    expect(header.querySelector(".desktop-more-btn, .mobile-more-btn")).toBeNull();
    expect(within(header).queryByRole("button", { name: /More options/ })).toBeNull();
    const chip = await within(header).findByTestId("header-auth-status");
    expect(chip.tagName).toBe("BUTTON");
    expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    expect(chip).toHaveAttribute("aria-expanded", "false");

    await user.click(chip);
    const menu = await screen.findByRole("dialog", { name: "Accounts" });
    expect(chip).toHaveAttribute("aria-expanded", "true");
    expect(chip).toHaveAttribute("aria-controls", menu.id);
    expect(within(menu).getByTestId("account-switcher")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull();
    expect(chip).toHaveAttribute("aria-expanded", "false");
    expect(chip).toHaveFocus();

    await user.keyboard("{Enter}");
    const keyboardMenu = await screen.findByRole("dialog", { name: "Accounts" });
    await waitFor(() => expect(keyboardMenu.contains(document.activeElement)).toBe(true));
    await user.keyboard("{Escape}");
    await user.keyboard("{ArrowDown}");
    expect(await screen.findByRole("dialog", { name: "Accounts" })).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Accounts" })).toBeNull();
  });

  it("keeps the mobile more menu", async () => {
    const { user } = await start(true);
    const more = await screen.findByRole("button", { name: "More options" });
    expect(more).toHaveClass("mobile-more-btn");
    await user.click(more);
    expect(await screen.findByRole("dialog", { name: "More options" })).toBeInTheDocument();
  });

  it("leaves only the Settings gear at the bottom of the desktop rail", async () => {
    await start();
    const rail = await screen.findByRole("navigation", { name: "App" });
    expect(within(rail).queryByRole("button", { name: "Your profile" })).toBeNull();
    expect(rail.querySelector(".rail-avatar, .rail-avatar-btn, .avatar")).toBeNull();
    const bottom = rail.querySelector(".icon-rail-bottom") as HTMLElement;
    expect(bottom.children).toHaveLength(1);
    expect(within(bottom).getByRole("link", { name: "Settings" })).toBeInTheDocument();
    act(() => useSession.getState().reset());
    expect(within(rail).queryByRole("link", { name: "Connect a wallet" })).toBeNull();
  });

  it("opens the New chat sheet from the desktop plus button", async () => {
    const { user } = await start();
    const header = document.querySelector(".chat-list-header") as HTMLElement;
    const plus = within(header).getByRole("button", { name: "New chat" });
    expect(plus).toHaveClass("mobile-new-chat-btn");
    expect(plus.querySelector('svg path[d="M12 5v14M5 12h14"]')).not.toBeNull();
    await user.click(plus);
    expect(await screen.findByRole("dialog", { name: "New chat" })).toBeInTheDocument();
  });
});
