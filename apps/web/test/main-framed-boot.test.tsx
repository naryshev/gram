import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bootSignedInApp = vi.hoisted(() => vi.fn(async (_root: HTMLElement) => undefined));
const createLiveRuntime = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("runtime must not start while framed");
  }),
);
const restore = vi.hoisted(() => vi.fn(async () => null));

vi.mock("../src/boot-app.js", () => ({
  bootSignedInApp: (root: HTMLElement) => bootSignedInApp(root),
}));

vi.mock("../src/adapters/runtime.js", () => ({
  createLiveRuntime: () => createLiveRuntime(),
}));

vi.mock("../src/adapters/wallet-connect.js", () => ({
  createWalletConnectConnector: () => ({
    restore: () => restore(),
    connect: async () => {
      throw new Error("connect must not run while framed");
    },
  }),
}));

vi.mock("../src/lib/frame-diagnostics.js", () => ({
  sendFrameDiagnostics: () => undefined,
}));

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  bootSignedInApp.mockClear();
  createLiveRuntime.mockClear();
  restore.mockClear();
  vi.resetModules();
});

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  document.body.innerHTML = "";
});

describe("main.tsx framed boot", () => {
  it("renders the interstitial and never boots the signed-in app when framed", async () => {
    setFramed(true);
    await import("../src/main.js");
    await waitFor(() => {
      expect(document.querySelector('[data-testid="framed-app-interstitial"]')).not.toBeNull();
    });
    expect(bootSignedInApp).not.toHaveBeenCalled();
    expect(createLiveRuntime).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it("boots the signed-in app when the window is top-level", async () => {
    setFramed(false);
    await import("../src/main.js");
    await waitFor(() => {
      expect(bootSignedInApp).toHaveBeenCalledTimes(1);
    });
    expect(document.querySelector('[data-testid="framed-app-interstitial"]')).toBeNull();
    expect(createLiveRuntime).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });
});
