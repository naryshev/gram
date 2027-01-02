import { afterEach, describe, expect, it, vi } from "vitest";
import {
  grantEmbedConsent,
  installEmbedIframeGuard,
  resetEmbedIframeGuardForTests,
} from "../src/embed/iframe-guard.js";
import { pairEmbedWallet } from "../src/embed/pair-wallet.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  resetEmbedIframeGuardForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("embed pairing origin confirmation", () => {
  it("stops before loading the wallet when the pinned origin was not the one confirmed", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    const parent = { postMessage: vi.fn() };
    Object.defineProperty(window, "top", { configurable: true, get: () => parent });
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
    installEmbedIframeGuard();
    grantEmbedConsent();
    const event = new MessageEvent("message", {
      data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
      origin: "https://evil.example",
    });
    Object.defineProperty(event, "source", { value: parent });
    window.dispatchEvent(event);

    await expect(
      pairEmbedWallet({
        projectId: "test-project",
        expectedOriginLabel: "unknown app",
      }),
    ).rejects.toThrow(/Confirm that origin before pairing/);
    expect((globalThis as { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet).toBe(
      false,
    );
  });

  it("clears the iframe allow flag when pairing cannot start", async () => {
    await expect(pairEmbedWallet({ projectId: null })).rejects.toThrow(
      /WalletConnect is not configured/,
    );
    expect((globalThis as { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet).toBe(
      false,
    );
  });
});
