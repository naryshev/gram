import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FramedAppInterstitial,
  shouldBlockFramedApp,
} from "../src/components/FramedAppInterstitial.js";
import { createWalletConnectConnector } from "../src/adapters/wallet-connect.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  vi.restoreAllMocks();
});

describe("framed signed-in app interstitial", () => {
  it("shows the interstitial instead of the app when framed", () => {
    setFramed(true);
    expect(shouldBlockFramedApp()).toBe(true);
    render(<FramedAppInterstitial />);
    expect(screen.getByTestId("framed-app-interstitial")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Open Gram in a new tab/i })).toHaveAttribute(
      "href",
      "https://app.usegram.app/",
    );
    expect(screen.getByRole("link", { name: /connect page/i })).toHaveAttribute("href", "/embed");
  });

  it("does not restore or auto-connect a wallet while framed", async () => {
    setFramed(true);
    const connector = createWalletConnectConnector("test-project");
    await expect(connector.restore()).resolves.toBeNull();
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);
  }, 20_000);

  it("boots the signed-in app only when the window is top-level", () => {
    setFramed(false);
    expect(shouldBlockFramedApp()).toBe(false);
  });
});
