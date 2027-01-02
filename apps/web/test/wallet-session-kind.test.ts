import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testBindingInput } from "./wallet-sign-fixture.js";

const h = vi.hoisted(() => {
  const state = {
    instances: [] as unknown[],
    sessions: [] as Array<{
      topic: string;
      expiry?: number;
      namespaces?: { hedera?: { accounts?: string[] } };
    }>,
    signCalls: [] as Array<{ signerAccountId: string; message: string }>,
    account: "0.0.1234",
  };
  return state;
});

vi.mock("@hiero-ledger/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hiero-ledger/sdk")>();
  return { ...actual, LedgerId: { MAINNET: "mainnet" } };
});

vi.mock("@hashgraph/hedera-wallet-connect", () => {
  class DAppConnector {
    signers: Array<{ topic?: string; getAccountId(): { toString(): string }; getLedgerId?: () => { toString(): string } }> =
      [];
    walletConnectClient: unknown;
    walletConnectModal = { closeModal: () => undefined };
    constructor() {
      h.instances.push(this);
    }
    async init() {
      this.walletConnectClient = {
        session: {
          getAll: () => h.sessions,
          delete: async () => undefined,
        },
        ping: async () => undefined,
        core: {
          pairing: {
            getPairings: () => [],
            disconnect: async () => undefined,
          },
          relayer: {
            connected: true,
            transportOpen: async () => undefined,
            restartTransport: async () => undefined,
          },
        },
      };
    }
    async openModal() {
      this.signers = [
        {
          topic: "session-live",
          getAccountId: () => ({ toString: () => h.account }),
          getLedgerId: () => ({ toString: () => "mainnet" }),
        },
      ];
      h.sessions = [
        {
          topic: "session-live",
          expiry: Math.floor(Date.now() / 1000) + 3600,
          namespaces: { hedera: { accounts: ["hedera:mainnet:" + h.account] } },
        },
      ];
    }
    async signMessage(params: { signerAccountId: string; message: string }) {
      h.signCalls.push(params);
      return { signatureMap: "AQID" };
    }
    async disconnectAll() {}
  }
  return {
    DAppConnector,
    HederaChainId: { Mainnet: "hedera:mainnet" },
    HederaJsonRpcMethod: { SignMessage: "hedera_signMessage" },
    HederaSessionEvent: {},
  };
});

import { createWalletConnectConnector, resetWalletConnectStateForTests } from "../src/adapters/wallet-connect.js";
import { signWalletBinding } from "../src/lib/wallet-sign.js";
import { WALLETCONNECT_TYPED_METHOD_MISSING_MESSAGE } from "../src/lib/wallet-sign.js";
import {
  gateSessionUntilSplashRelease,
  holdForSplash,
  releaseSplash,
} from "../src/state/splash-release.js";

beforeEach(() => {
  resetWalletConnectStateForTests();
  h.instances = [];
  h.sessions = [];
  h.signCalls = [];
  h.account = "0.0.1234";
  sessionStorage.clear();
  localStorage.clear();
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
});

afterEach(() => {
  releaseSplash();
  resetWalletConnectStateForTests();
});

describe("WalletConnect session kind", () => {
  it("makes zero signing calls when a WalletConnect session is missing typed methods", async () => {
    const session = await createWalletConnectConnector("project").connect();
    expect(session.kind).toBe("walletconnect");
    const stripped = { ...session };
    delete stripped.signBinding;
    delete stripped.signRevocation;
    delete stripped.signLogin;
    delete stripped.signManageDevices;
    delete stripped.signDeviceReset;
    delete stripped.signHistoryBackup;
    holdForSplash();
    const gated = gateSessionUntilSplashRelease(stripped);
    expect(gated.kind).toBe("walletconnect");
    expect(gated.signBinding).toBeUndefined();
    releaseSplash();
    await expect(signWalletBinding(gated, testBindingInput("0.0.1234"))).rejects.toThrow(
      WALLETCONNECT_TYPED_METHOD_MISSING_MESSAGE,
    );
    expect(h.signCalls).toEqual([]);
  });

  it("calls the WalletConnect typed signBinding once after splash release", async () => {
    const session = await createWalletConnectConnector("project").connect();
    expect(session.kind).toBe("walletconnect");
    const signBinding = vi.fn(session.signBinding!.bind(session));
    session.signBinding = signBinding;
    holdForSplash();
    const gated = gateSessionUntilSplashRelease(session);
    expect(gated.kind).toBe("walletconnect");
    const pending = signWalletBinding(gated, testBindingInput("0.0.1234"));
    await Promise.resolve();
    expect(signBinding).not.toHaveBeenCalled();
    expect(h.signCalls).toEqual([]);
    releaseSplash();
    await pending;
    expect(signBinding).toHaveBeenCalledTimes(1);
    expect(h.signCalls).toHaveLength(1);
  });
});
