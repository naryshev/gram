import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FramedAppInterstitial,
  shouldBlockFramedApp,
} from "../src/components/FramedAppInterstitial.js";
import {
  createWalletConnectConnector,
  resetWalletConnectStateForTests,
} from "../src/adapters/wallet-connect.js";

const h = vi.hoisted(() => ({
  constructed: vi.fn(),
  init: vi.fn(),
  openModal: vi.fn(),
  hangInit: false,
  existingSession: false,
}));

vi.mock("@hashgraph/hedera-wallet-connect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hashgraph/hedera-wallet-connect")>();
  class DAppConnector {
    signers: Array<{ topic: string; getAccountId(): { toString(): string } }> = [];
    walletConnectClient: unknown;
    walletConnectModal = { closeModal: () => undefined };
    constructor() {
      h.constructed();
    }
    async init() {
      h.init();
      if (h.hangInit) await new Promise(() => undefined);
      const sessions = h.existingSession
        ? [{ topic: "session", namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } } }]
        : [];
      if (h.existingSession) {
        this.signers = [{ topic: "session", getAccountId: () => ({ toString: () => "0.0.1234" }) }];
      }
      const pairings = {
        getPairings: () => [],
        disconnect: async () => undefined,
        pairings: { delete: async () => undefined },
      };
      this.walletConnectClient = {
        session: { getAll: () => sessions, delete: async () => undefined },
        ping: async () => undefined,
        extend: async () => undefined,
        on: () => undefined,
        core: {
          pairing: pairings,
          relayer: {
            connected: true,
            transportOpen: async () => undefined,
            restartTransport: async () => undefined,
          },
        },
      };
    }
    async openModal() {
      h.openModal();
      this.signers = [{ topic: "session", getAccountId: () => ({ toString: () => "0.0.1234" }) }];
      return { topic: "session" };
    }
  }
  return { ...actual, DAppConnector };
});

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

beforeEach(() => {
  resetWalletConnectStateForTests();
  vi.clearAllMocks();
  h.hangInit = false;
  h.existingSession = false;
});

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  vi.restoreAllMocks();
  resetWalletConnectStateForTests();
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
    expect(h.constructed).not.toHaveBeenCalled();
    expect(h.init).not.toHaveBeenCalled();
  });

  it("rejects a framed connection immediately without initializing WalletConnect", async () => {
    setFramed(true);
    h.hangInit = true;
    const connector = createWalletConnectConnector("test-project");
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);
    // A rejected framed attempt must not leave the connector stuck in flight.
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);
    expect(h.constructed).not.toHaveBeenCalled();
    expect(h.init).not.toHaveBeenCalled();
    expect(h.openModal).not.toHaveBeenCalled();
  });

  it("fails closed without initializing WalletConnect when the top window is inaccessible", async () => {
    Object.defineProperty(window, "top", {
      configurable: true,
      get: () => {
        throw new Error("access denied");
      },
    });
    const connector = createWalletConnectConnector("test-project");
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);
    expect(h.constructed).not.toHaveBeenCalled();
    expect(h.init).not.toHaveBeenCalled();
  });

  it("does not return a previously stored session to a framed app", async () => {
    h.existingSession = true;
    setFramed(false);
    const connector = createWalletConnectConnector("test-project");
    await expect(connector.restore()).resolves.toMatchObject({ accountId: "0.0.1234" });

    setFramed(true);
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);
    expect(h.init).toHaveBeenCalledTimes(1);
    expect(h.openModal).not.toHaveBeenCalled();

    setFramed(false);
    await expect(connector.connect()).resolves.toMatchObject({ accountId: "0.0.1234" });
    expect(h.openModal).not.toHaveBeenCalled();
  });

  it("initializes WalletConnect and connects when the window is top-level", async () => {
    setFramed(true);
    const connector = createWalletConnectConnector("test-project");
    await expect(connector.connect()).rejects.toThrow(/cannot connect a wallet while framed/);

    setFramed(false);
    await expect(connector.connect()).resolves.toMatchObject({ accountId: "0.0.1234" });
    expect(h.constructed).toHaveBeenCalledTimes(1);
    expect(h.init).toHaveBeenCalledTimes(1);
    expect(h.openModal).toHaveBeenCalledTimes(1);
  });

  it("boots the signed-in app only when the window is top-level", () => {
    setFramed(false);
    expect(shouldBlockFramedApp()).toBe(false);
  });
});
