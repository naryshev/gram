import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { connectWallet } from "../src/adapters/chain-wallet.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { setSplashShownForTests } from "../src/components/SplashGate.js";
import { readStoredTheme } from "../src/lib/theme.js";
import { writeStoredTokens } from "../src/lib/api-session.js";
import { clearLiveWalletSessionsForTests, upsertStoredAccount } from "../src/lib/multi-account.js";
import { releaseSplash, useSplashRelease } from "../src/state/splash-release.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const themeBoot = readFileSync(join(rootDir, "public/theme-boot.js"), "utf8");

let route = "";
function RouteProbe() {
  route = useLocation().pathname;
  return null;
}

function mount(path: string, runtime: AppRuntime) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <RouteProbe />
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

function signedInRuntime() {
  const runtime = composerRuntime();
  const signMessage = vi.fn(async () => ({ signatureMapB64url: "signed" }));
  const session = createMemorySession({ accountId: "0.0.1234", signMessage });
  const connect = vi.fn(async () => session);
  runtime.connector.restore = vi.fn(async () => session);
  runtime.connector.connect = connect;
  const ensureReady = vi.spyOn(runtime.chat, "ensureReady").mockImplementation(async (current) => {
    await current.signMessage("link device");
  });
  const openSelf = vi.spyOn(runtime.chat, "openSelf").mockResolvedValue({ topicId: "0.0.88", status: "ok" } as never);
  return { runtime, signMessage, connect, ensureReady, openSelf };
}

function tap() {
  fireEvent.click(screen.getByRole("button", { name: "Tap to enter Gram" }));
}

function bootTheme() {
  document.head.querySelectorAll('meta[name="color-scheme"], meta[name="theme-color"]').forEach((n) => n.remove());
  const scheme = document.createElement("meta");
  scheme.name = "color-scheme";
  scheme.content = "light";
  const color = document.createElement("meta");
  color.name = "theme-color";
  document.head.append(scheme, color);
  window.eval(themeBoot);
  return { scheme, color };
}

describe("splash release gate", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("min-width: 768px"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    setSplashShownForTests(false);
  });

  afterEach(() => {
    releaseSplash();
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme-system");
  });

  it("restores the session silently and waits for the tap before prompting or navigating", async () => {
    const { runtime, signMessage, connect, ensureReady, openSelf } = signedInRuntime();
    mount("/", runtime);
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe("0.0.1234"));
    await settle();

    expect(useSplashRelease.getState().splashReleased).toBe(false);
    expect(ensureReady).not.toHaveBeenCalled();
    expect(signMessage).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(openSelf).not.toHaveBeenCalled();
    expect(route).toBe("/");

    tap();

    await waitFor(() => expect(signMessage).toHaveBeenCalledTimes(1));
    expect(ensureReady).toHaveBeenCalled();
    // Desktop root stays on / with a blank right pane (no auto-opened chat).
    await settle();
    expect(route).toBe("/");
    expect(screen.queryByTestId("desktop-blank-pane")).toBeInTheDocument();
    expect(useSplashRelease.getState().splashReleased).toBe(true);
  });

  it("restores a stored account (wallet not reconnected) only after the tap, and gates its signatures", async () => {
    const runtime = composerRuntime();
    const signMessage = vi.fn(async () => ({ signatureMapB64url: "signed" }));
    const wallet = createMemorySession({ accountId: "0.0.1234", signMessage });
    const connect = vi.fn(async () => wallet);
    runtime.connector.restore = vi.fn(async () => null);
    runtime.connector.connect = connect;
    const ensureReady = vi.spyOn(runtime.chat, "ensureReady").mockImplementation(async (current) => {
      await current.signMessage("link device");
    });
    vi.spyOn(runtime.chat, "openSelf").mockResolvedValue({ topicId: "0.0.88", status: "ok" } as never);
    clearLiveWalletSessionsForTests();
    upsertStoredAccount({ accountId: "0.0.1234", network: "mainnet" });
    localStorage.setItem("gram-active-account-v1", "0.0.1234");
    const future = Math.floor(Date.now() / 1000) + 3600;
    const jwt = (exp: number) =>
      [btoa(JSON.stringify({ alg: "HS256" })), btoa(JSON.stringify({ exp })), "sig"]
        .map((part) => part.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""))
        .join(".");
    writeStoredTokens("0.0.1234", { access: jwt(future), refresh: jwt(future) });

    mount("/", runtime);
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe("0.0.1234"));
    await settle();
    expect(useSplashRelease.getState().splashReleased).toBe(false);
    expect(ensureReady).not.toHaveBeenCalled();

    const signing = useSession.getState().session!.signMessage("background");
    await settle();
    expect(connect).not.toHaveBeenCalled();
    expect(signMessage).not.toHaveBeenCalled();

    tap();
    await signing;
    expect(signMessage).toHaveBeenCalledWith("background");
    await waitFor(() => expect(ensureReady).toHaveBeenCalled());
  });

  it("keeps a signed-out user on the launch route and opens Connect only after the tap", async () => {
    const runtime = composerRuntime();
    const connect = vi.fn(async () => createMemorySession({ accountId: "0.0.1234" }));
    runtime.connector.connect = connect;
    mount("/", runtime);
    await settle();
    expect(route).toBe("/");
    expect(connect).not.toHaveBeenCalled();

    const pendingConnect = connectWallet(runtime.connector);
    await settle();
    expect(connect).not.toHaveBeenCalled();

    tap();
    await waitFor(() => expect(route).toBe("/connect"));
    await pendingConnect;
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("defers any signature requested through a restored session", async () => {
    const { runtime, signMessage } = signedInRuntime();
    mount("/settings", runtime);
    await waitFor(() => expect(useSession.getState().session).not.toBeNull());
    const signing = useSession.getState().session!.signMessage("background");
    await settle();
    expect(signMessage).not.toHaveBeenCalled();
    expect(route).toBe("/settings");
    tap();
    await signing;
    expect(signMessage).toHaveBeenCalledWith("background");
  });

  it.each(["/connect", "/i/example"])("skips the splash on %s and starts normally", async (path) => {
    const { runtime, ensureReady, signMessage } = signedInRuntime();
    mount(path, runtime);
    await settle();
    expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument();
    expect(useSplashRelease.getState().splashReleased).toBe(true);
    expect(ensureReady).toHaveBeenCalled();
    expect(signMessage).toHaveBeenCalledTimes(1);
  });
});

describe("light theme default", () => {
  beforeEach(() => {
    localStorage.removeItem("gram-theme");
    useSession.getState().reset();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-color-scheme: dark"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme-system");
  });

  it("defaults to light before paint even when the OS prefers dark", async () => {
    expect(readStoredTheme()).toBe("light");
    const { scheme, color } = bootTheme();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.style.backgroundColor).toBe("rgb(255, 244, 204)");
    expect(scheme.content).toBe("light");
    expect(color.content).toBe("#fff4cc");

    mount("/chats", composerRuntime());
    await settle();
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("keeps an explicitly stored dark choice", async () => {
    localStorage.setItem("gram-theme", "dark");
    const { scheme, color } = bootTheme();
    expect(readStoredTheme()).toBe("dark");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(scheme.content).toBe("dark");
    expect(color.content).toBe("#190820");

    mount("/chats", composerRuntime());
    await settle();
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
  });

  it("follows the OS only when the user stored System", () => {
    localStorage.setItem("gram-theme", "system");
    const { scheme, color } = bootTheme();
    expect(readStoredTheme()).toBe("system");
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.documentElement.hasAttribute("data-theme-system")).toBe(true);
    expect(scheme.content).toBe("light dark");
    expect(color.content).toBe("#190820");
  });
});
