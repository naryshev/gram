import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  constructed: false,
  respondedAfterConstruct: false,
  connectExtensionCalls: 0,
  extensions: [] as Array<{ id: string; available?: boolean; availableInIframe?: boolean }>,
}));

vi.mock("@hiero-ledger/sdk", () => ({ LedgerId: { MAINNET: "mainnet" } }));

vi.mock("@hashgraph/hedera-wallet-connect", () => {
  class DAppConnector {
    signers: Array<{ getAccountId(): { toString(): string } }> = [];
    walletConnectClient = {};
    extensions = h.extensions;
    checkIframeConnect = async () => undefined;
    async init() {
      h.constructed = true;
    }
    async connectExtension() {
      h.connectExtensionCalls += 1;
      this.signers = [{ getAccountId: () => ({ toString: () => "0.0.1234" }) }];
    }
  }
  return {
    DAppConnector,
    HederaChainId: { Mainnet: "hedera:mainnet" },
    HederaJsonRpcMethod: { SignMessage: "hedera_signMessage" },
    HederaSessionEvent: { ChainChanged: "chain_changed", AccountsChanged: "accounts_changed" },
  };
});

import { pairEmbedWallet } from "../src/embed/pair-wallet.js";
import { resetEmbedIframeGuardForTests } from "../src/embed/iframe-guard.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

function frameParent() {
  const parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "top", { configurable: true, get: () => parent });
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
  return parent;
}

function answerParent(parent: object) {
  if (h.constructed) h.respondedAfterConstruct = true;
  const event = new MessageEvent("message", {
    data: { type: "hedera-iframe-response", metadata: { id: "hashpack-iframe" } },
    origin: "https://wallet.example",
  });
  Object.defineProperty(event, "source", { value: parent });
  window.dispatchEvent(event);
  h.extensions.splice(0, h.extensions.length, {
    id: "hashpack-iframe",
    available: true,
    availableInIframe: true,
  });
}

beforeEach(() => {
  h.constructed = false;
  h.respondedAfterConstruct = false;
  h.connectExtensionCalls = 0;
  h.extensions = [];
  resetEmbedIframeGuardForTests();
});

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  resetEmbedIframeGuardForTests();
});

describe("embed HashPack pairing", () => {
  it("constructs the connector before waiting for the iframe wallet reply", async () => {
    const parent = frameParent();
    const pending = pairEmbedWallet({ projectId: "project" });
    await vi.waitFor(() => expect(h.constructed).toBe(true));
    answerParent(parent);
    await expect(pending).resolves.toEqual({ accountId: "0.0.1234" });
    expect(h.respondedAfterConstruct).toBe(true);
    expect(h.connectExtensionCalls).toBe(1);
  });
});
