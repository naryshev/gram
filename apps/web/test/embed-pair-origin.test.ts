import { afterEach, describe, expect, it, vi } from "vitest";
import {
  grantEmbedConsent,
  installEmbedIframeGuard,
  resetEmbedIframeGuardForTests,
} from "../src/embed/iframe-guard.js";
import { pairEmbedWallet } from "../src/embed/pair-wallet.js";

const connectExtension = vi.fn(async () => undefined);

vi.mock("@hashgraph/hedera-wallet-connect", () => ({
  DAppConnector: class {
    signers = [];
    extensions = [{ id: "wallet", available: true, availableInIframe: true }];
    walletConnectClient = {};
    checkIframeConnect = async () => undefined;
    connectExtension = connectExtension;
    async init() {
      return undefined;
    }
  },
  HederaChainId: { Mainnet: "hedera:mainnet" },
  HederaJsonRpcMethod: {},
  HederaSessionEvent: { ChainChanged: "chainChanged", AccountsChanged: "accountsChanged" },
}));

vi.mock("@hiero-ledger/sdk", () => ({
  LedgerId: { MAINNET: "mainnet" },
}));

const originalTop = Object.getOwnPropertyDescriptor(window, "top");
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  resetEmbedIframeGuardForTests();
  connectExtension.mockClear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("embed pairing origin confirmation", () => {
  it("stops before pairing when the pinned origin was not the one confirmed", async () => {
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
    expect(connectExtension).not.toHaveBeenCalled();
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
