import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { setSplashShownForTests } from "../src/components/SplashGate.js";
import { filterSettingsSearch } from "../src/pages/SettingsPage.js";
import { readGramSettings } from "../src/lib/gram-settings.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const A = "0.0.1234";

function mobileMedia() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    onchange: null,
    dispatchEvent: () => false,
  }));
}

describe("Settings > Privacy", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    sessionStorage.clear();
    setSplashShownForTests(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    useSession.getState().setSession(createMemorySession({ accountId: A }));
  });

  it("is listed on the root and indexed by Settings search", async () => {
    renderApp("/settings");
    const link = await screen.findByRole("link", { name: /Privacy/ });
    expect(link).toHaveAttribute("href", "/settings/privacy");
    expect(filterSettingsSearch("read receipts").map((e) => e.to)).toContain("/settings/privacy#send-read-receipts");
    expect(filterSettingsSearch("typing").map((e) => e.to)).toContain("/settings/privacy#typing-indicators");
  });

  it("moves the read-receipts toggle out of Notifications", async () => {
    renderApp("/settings/notifications");
    await screen.findAllByRole("switch", { name: "Show notifications" });
    expect(screen.queryByRole("switch", { name: "Send read receipts" })).toBeNull();
  });

  it("updates read receipts optimistically and rolls back on error", async () => {
    const runtime = composerRuntime();
    runtime.chat.loadReadReceiptsSetting = vi.fn(async () => true);
    let reject!: (cause: Error) => void;
    runtime.chat.setReadReceiptsSetting = vi.fn(
      () => new Promise<boolean>((_resolve, rej) => (reject = rej)),
    );
    runtime.chat.getTypingIndicatorsSetting = vi.fn(async () => null);
    renderApp("/settings/privacy", runtime);
    const toggle = await screen.findByRole("switch", { name: "Send read receipts" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(runtime.chat.setReadReceiptsSetting).toHaveBeenCalledWith(false);
    await act(async () => {
      reject(new Error("offline"));
    });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(readGramSettings(A).sendReadReceipts).toBe(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(/read receipts/i);
  });

  it("disables read receipts with a note when the GET fails", async () => {
    const runtime = composerRuntime();
    runtime.chat.loadReadReceiptsSetting = vi.fn(async () => {
      throw new Error("500");
    });
    renderApp("/settings/privacy", runtime);
    const toggle = await screen.findByRole("switch", { name: "Send read receipts" });
    await waitFor(() => expect(toggle).toBeDisabled());
    expect(screen.getByText(/can't be loaded right now/)).toBeInTheDocument();
  });

  it("hides the typing row when the endpoint is unavailable (404)", async () => {
    const runtime = composerRuntime();
    runtime.chat.loadReadReceiptsSetting = vi.fn(async () => true);
    runtime.chat.getTypingIndicatorsSetting = vi.fn(async () => null);
    renderApp("/settings/privacy", runtime);
    await screen.findByRole("switch", { name: "Send read receipts" });
    await waitFor(() => expect(runtime.chat.getTypingIndicatorsSetting).toHaveBeenCalled());
    expect(screen.queryByRole("switch", { name: "Typing indicators" })).toBeNull();
  });

  it("shows the typing row on 200 and rolls back a failed update", async () => {
    const runtime = composerRuntime();
    runtime.chat.loadReadReceiptsSetting = vi.fn(async () => true);
    runtime.chat.getTypingIndicatorsSetting = vi.fn(async () => true);
    runtime.chat.setTypingIndicatorsSetting = vi.fn(async () => {
      throw new Error("nope");
    });
    renderApp("/settings/privacy", runtime);
    const toggle = await screen.findByRole("switch", { name: "Typing indicators" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(runtime.chat.setTypingIndicatorsSetting).toHaveBeenCalledWith(false);
  });

  it("uses outline SVG icons on every Settings row", async () => {
    for (const path of ["/settings", "/settings/privacy", "/settings/storage", "/settings/chats", "/settings/help"]) {
      const view = renderApp(path);
      await screen.findAllByRole("heading");
      const scope = document.querySelector('[data-settings-view="' + (path.split("/")[2] ?? "root") + '"]') ?? document.body;
      for (const row of scope.querySelectorAll(".ios-row:not(.ios-profile-main):not(.ios-wallet-row)")) {
        const svg = row.querySelector(".ios-row-icon svg.gram-icon");
        expect(svg, path + " row missing icon: " + row.textContent).not.toBeNull();
        expect(svg!.getAttribute("fill")).toBe("none");
      }
      expect(scope.textContent ?? "").not.toMatch(/[\u2190-\u27BF\u{1F300}-\u{1FAFF}]/u);
      view.unmount();
    }
  });
});

describe("mobile tab bar on Settings subpages", () => {
  beforeEach(() => {
    useSession.getState().reset();
    localStorage.clear();
    sessionStorage.clear();
    setSplashShownForTests(true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    mobileMedia();
  });
  afterEach(() => {
    delete document.documentElement.dataset.settingsSubpage;
  });

  it("stays visible on the Settings root", async () => {
    renderApp("/settings");
    expect(await screen.findByTestId("mobile-tabbar")).toBeInTheDocument();
    expect(document.documentElement.dataset.settingsSubpage).toBeUndefined();
  });

  it("is hidden on a Settings subpage", async () => {
    renderApp("/settings/privacy");
    await screen.findByRole("switch", { name: "Send read receipts" }).catch(() => null);
    await waitFor(() => expect(document.documentElement.dataset.settingsSubpage).toBe("open"));
  });
});

describe("SplashGate exit timer", () => {
  beforeEach(() => {
    useSession.getState().reset();
    sessionStorage.clear();
    setSplashShownForTests(false);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears the exit timeout on unmount", async () => {
    const runtime = composerRuntime();
    runtime.connector.restore = async () => null;
    const view = renderApp("/", runtime);
    const splash = await screen.findByTestId("splash-screen");
    await act(async () => {
      await Promise.resolve();
    });
    vi.useFakeTimers();
    const setSpy = vi.spyOn(window, "setTimeout");
    const clearSpy = vi.spyOn(window, "clearTimeout");
    fireEvent.click(splash.querySelector(".splash-tap")!);
    await act(async () => {
      await Promise.resolve();
    });
    const exitIndex = setSpy.mock.calls.findIndex((call) => call[1] === 260);
    expect(exitIndex).toBeGreaterThanOrEqual(0);
    const exitId = setSpy.mock.results[exitIndex]!.value;
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.unmount();
    expect(clearSpy.mock.calls.some((call) => call[0] === exitId)).toBe(true);
    expect(() => vi.runAllTimers()).not.toThrow();
  });
});
