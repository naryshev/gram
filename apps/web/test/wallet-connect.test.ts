import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";


const h = vi.hoisted(() => {
  const state = {
    instances: [] as unknown[],
    pairings: [] as { topic: string; expiry: number; active: boolean }[],
    sessions: [] as { topic: string; pairingTopic?: string }[],
    deletedSessions: [] as string[],
    restoreSessionsOnInit: false,
    deletedPairings: [] as string[],
    disconnectedPairings: [] as string[],
    pairingDisconnectHangs: false,
    transportOpenCalls: 0,
    restartTransportCalls: 0,
    connected: true,
    openModalCalls: 0,
    connectExtensionCalls: 0,
    nextExtension: null as null | (() => Promise<string | null>),
    closeModalCalls: 0,
    initFails: false,
    /** Per openModal call behaviour. */
    nextApproval: null as null | (() => Promise<string | null>),
    pendingRejects: [] as ((reason: Error) => void)[],
    account: "0.0.1234" as string,
    disconnectAllCalls: 0,
    connectUriCalls: 0,
    additionalAccount: "0.0.9690555",
    disconnectAllHangs: false,
    disconnectAllThrows: false,
    deferDisconnectAll: false,
    pendingDisconnectAll: [] as Array<() => void>,
    executeCalls: 0,
    pingGate: null as null | (() => Promise<void>),
  };
  return state;
});

vi.mock("@hiero-ledger/sdk", () => ({ LedgerId: { MAINNET: "mainnet" } }));

vi.mock("@hashgraph/hedera-wallet-connect", () => {
  class DAppConnector {
    signers: Array<{ getAccountId(): { toString(): string } }> = [];
    walletConnectClient: unknown;
    walletConnectModal = {
      closeModal: () => {
        h.closeModalCalls += 1;
      },
    };
    ctorArgs: unknown[];
    signCalls: unknown[] = [];
    constructor(...args: unknown[]) {
      this.ctorArgs = args;
      h.instances.push(this);
    }
    async init() {
      if (h.initFails) return; // library swallows init errors and leaves client undefined
      if (h.restoreSessionsOnInit && h.sessions.length > 0) {
        // Like the library: init() restores signers from sessions persisted in storage.
        this.signers = [{ getAccountId: () => ({ toString: () => h.account }) }];
      }
      this.walletConnectClient = {
        session: {
          getAll: () => h.sessions,
          delete: async (topic: string) => {
            h.deletedSessions.push(topic);
            h.sessions = h.sessions.filter((s) => s.topic !== topic);
          },
        },
        ping: async () => {
          if (h.pingGate) await h.pingGate();
        },
        core: {
          pairing: {
            getPairings: () => h.pairings,
            disconnect: async ({ topic }: { topic: string }) => {
              h.disconnectedPairings.push(topic);
              if (h.pairingDisconnectHangs) await new Promise(() => undefined);
              h.pairings = h.pairings.filter((p) => p.topic !== topic);
            },
            pairings: {
              delete: async (topic: string) => {
                h.deletedPairings.push(topic);
                h.pairings = h.pairings.filter((p) => p.topic !== topic);
              },
            },
          },
          relayer: {
            get connected() {
              return h.connected;
            },
            transportOpen: async () => {
              h.transportOpenCalls += 1;
              h.connected = true;
            },
            restartTransport: async () => {
              h.restartTransportCalls += 1;
              h.connected = true;
            },
          },
        },
      };
    }
    extensions = [{ id: "hashpack", availableInIframe: true, available: true }];
    async connectExtension() {
      h.connectExtensionCalls += 1;
      const behaviour = h.nextExtension;
      const account = behaviour ? await behaviour() : h.account;
      if (account === null) throw new Error("iframe rejected");
      this.signers = [{ getAccountId: () => ({ toString: () => account }) }];
      return { topic: "iframe-session" };
    }
    async openModal(_topic?: string, throwErrorOnReject = false) {
      h.openModalCalls += 1;
      // Each new modal creates a fresh wc: pairing proposal.
      h.pairings = [...h.pairings, { topic: "proposal-" + h.openModalCalls, expiry: Math.floor(Date.now() / 1000) + 300, active: false }];
      const behaviour = h.nextApproval;
      const account = behaviour ? await behaviour() : h.account;
      if (throwErrorOnReject && account === null) throw new Error("User rejected pairing");
      if (account === null) return undefined;
      this.signers = [{ getAccountId: () => ({ toString: () => account }) }];
      return { topic: "session" };
    }
    connectUriCalls = 0;
    async connectURI() {
      this.connectUriCalls += 1;
      h.connectUriCalls += 1;
      const account = h.additionalAccount;
      return {
        uri: "wc:pairing-" + h.connectUriCalls,
        approval: async () => {
          h.sessions = [...h.sessions, { topic: "session-new" }];
          return {
            topic: "session-new",
            namespaces: { hedera: { accounts: ["hedera:mainnet:" + account] } },
          };
        },
      };
    }
    async onSessionConnected(session: { namespaces?: { hedera?: { accounts?: string[] } } }) {
      const acct = session.namespaces?.hedera?.accounts?.[0]?.split(":").pop() ?? "";
      this.signers = [...this.signers, { getAccountId: () => ({ toString: () => acct }) }];
    }
    async disconnectAll() {
      h.disconnectAllCalls += 1;
      if (h.deferDisconnectAll) {
        // Slow relay: completes later and clears signers on this instance, like the library.
        await new Promise<void>((resolve) => h.pendingDisconnectAll.push(resolve));
        this.signers = [];
        return;
      }
      if (h.disconnectAllHangs) await new Promise(() => undefined);
      if (h.disconnectAllThrows) throw new Error("relay down");
      this.signers = [];
      h.sessions = [];
    }
    async signMessage() {
      return "AQID";
    }
    async signAndExecuteTransaction() {
      h.executeCalls += 1;
      return { transactionId: "0.0.1@1.2" };
    }
  }
  return {
    DAppConnector,
    HederaChainId: { Mainnet: "hedera:mainnet" },
    HederaJsonRpcMethod: { SignMessage: "hedera_signMessage" },
    HederaSessionEvent: { ChainChanged: "chain_changed", AccountsChanged: "accounts_changed" },
  };
});

import {
  WALLET_CONNECT_TIMEOUT_MESSAGE,
  cleanupStalePairings,
  connectAdditionalWallet,
  createWalletConnectConnector,
  prepareAdditionalWalletPairing,
  resetWalletConnectStateForTests,
} from "../src/adapters/wallet-connect.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { isHederaWalletSession } from "../src/adapters/hedera-session.js";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

const never = () => new Promise<string | null>(() => undefined);

beforeEach(() => {
  resetWalletConnectStateForTests();
  h.instances = [];
  h.pairings = [];
  h.sessions = [];
  h.deletedSessions = [];
  h.restoreSessionsOnInit = false;
  h.deletedPairings = [];
  h.disconnectedPairings = [];
  h.pairingDisconnectHangs = false;
  h.transportOpenCalls = 0;
  h.restartTransportCalls = 0;
  h.connected = true;
  h.openModalCalls = 0;
  h.connectExtensionCalls = 0;
  h.nextExtension = null;
  h.closeModalCalls = 0;
  h.initFails = false;
  h.nextApproval = null;
  h.account = "0.0.1234";
  h.disconnectAllCalls = 0;
  h.disconnectAllHangs = false;
  h.disconnectAllThrows = false;
  h.deferDisconnectAll = false;
  h.pendingDisconnectAll = [];
  h.executeCalls = 0;
  h.pingGate = null;
  localStorage.removeItem("gram-wc-logged-out");
  setVisibility("visible");
});

afterEach(() => {
  vi.useRealTimers();
  resetWalletConnectStateForTests();
});

describe("WalletConnect stale pairing cleanup", () => {
  it("removes stale, inactive, and expired pairings before opening a new pairing, keeping live-session pairings", async () => {
    const now = Math.floor(Date.now() / 1000);
    h.pairings = [
      { topic: "stale-inactive", expiry: now + 200, active: false },
      { topic: "expired", expiry: now - 10, active: true },
      { topic: "abandoned-active", expiry: now + 1000, active: true },
      { topic: "live-session", expiry: now + 1000, active: true },
    ];
    h.sessions = [{ topic: "s1", pairingTopic: "live-session" }];
    let pairingsAtModalOpen: string[] = [];
    h.nextApproval = async () => {
      pairingsAtModalOpen = h.pairings.map((p) => p.topic).filter((t) => !t.startsWith("proposal-"));
      return "0.0.1234";
    };
    const session = await createWalletConnectConnector("project").connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.disconnectedPairings.sort()).toEqual(["abandoned-active", "expired", "stale-inactive"]);
    expect(pairingsAtModalOpen).toEqual(["live-session"]);
  });

  it("falls back to local deletion when the relay disconnect hangs, and still opens the pairing", async () => {
    vi.useFakeTimers();
    h.pairings = [{ topic: "stuck", expiry: Math.floor(Date.now() / 1000) + 100, active: false }];
    h.pairingDisconnectHangs = true;
    const pending = createWalletConnectConnector("project").connect();
    await vi.advanceTimersByTimeAsync(2_000);
    const session = await pending;
    expect(session.accountId).toBe("0.0.1234");
    expect(h.deletedPairings).toContain("stuck");
    expect(h.openModalCalls).toBe(1);
  });

  it("does not throw when pairing cleanup itself throws", async () => {
    const connector = {
      signers: [],
      walletConnectClient: {
        core: {
          pairing: {
            getPairings: () => {
              throw new Error("store unavailable");
            },
          },
        },
      },
    };
    await expect(cleanupStalePairings(connector as never)).resolves.toEqual([]);
  });
});

describe("WalletConnect timeout, failure, and cancel reset", () => {
  it("times out with an actionable message, closes the modal, and retries with a fresh pairing", async () => {
    vi.useFakeTimers();
    h.nextApproval = never;
    const connector = createWalletConnectConnector("project", { timeoutMs: 120_000 });
    const first = connector.connect();
    const firstResult = expect(first).rejects.toThrow(WALLET_CONNECT_TIMEOUT_MESSAGE);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(h.closeModalCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_500);
    await firstResult;
    expect(h.closeModalCalls).toBeGreaterThan(0);
    expect(h.openModalCalls).toBe(1);

    h.nextApproval = null;
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(2);
  });

  it("resets after the user cancels the modal so the next attempt opens a fresh pairing", async () => {
    h.nextApproval = async () => null;
    const connector = createWalletConnectConnector("project");
    await expect(connector.connect()).rejects.toThrow(/rejected/i);
    h.nextApproval = null;
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(2);
  });

  it("does not cache a failed initialization; retry re-creates the connector", async () => {
    h.initFails = true;
    const connector = createWalletConnectConnector("project");
    await expect(connector.connect()).rejects.toThrow(/initialize/i);
    expect(h.instances).toHaveLength(1);
    h.initFails = false;
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.instances).toHaveLength(2);
  });

  it("shares one pairing between concurrent connect taps", async () => {
    const connector = createWalletConnectConnector("project");
    const [a, b] = await Promise.all([connector.connect(), connector.connect()]);
    expect(a.accountId).toBe("0.0.1234");
    expect(b.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(1);
  });

  it("reuses a session approved after the timeout instead of starting another pairing", async () => {
    vi.useFakeTimers();
    let approveLate: (v: string) => void = () => undefined;
    h.nextApproval = () => new Promise<string | null>((resolve) => (approveLate = resolve));
    const connector = createWalletConnectConnector("project", { timeoutMs: 1_000 });
    const first = expect(connector.connect()).rejects.toThrow(WALLET_CONNECT_TIMEOUT_MESSAGE);
    await vi.advanceTimersByTimeAsync(1_100);
    await first;
    approveLate("0.0.5555");
    await vi.advanceTimersByTimeAsync(10);
    h.nextApproval = null;
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.5555");
    expect(h.openModalCalls).toBe(1);
  });
});

describe("WalletConnect account guardrails", () => {
  it("still rejects a 0x EVM address returned by the wallet", async () => {
    h.account = "0x52908400098527886E0F7030069857D2E4169EE7";
    await expect(createWalletConnectConnector("project").connect()).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
  });

  it("still rejects a HIP-30 0x EVM account and non-mainnet sessions", async () => {
    h.account = "hedera:mainnet:0x52908400098527886E0F7030069857D2E4169EE7";
    await expect(createWalletConnectConnector("project").connect()).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
    resetWalletConnectStateForTests();
    h.account = "hedera:testnet:0.0.1234";
    await expect(createWalletConnectConnector("project").connect()).rejects.toThrow(/mainnet/);
  });
});

describe("WalletConnect iOS background/foreground relay nudge", () => {
  it("reopens the relay transport on visibilitychange and pageshow during an in-flight connect", async () => {
    h.nextApproval = never;
    const connector = createWalletConnectConnector("project", { timeoutMs: 120_000 });
    const pending = connector.connect();
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(h.openModalCalls).toBe(1));
    const before = h.transportOpenCalls;

    setVisibility("hidden");
    h.connected = false; // iOS suspended the relay websocket
    expect(h.transportOpenCalls).toBe(before);

    setVisibility("visible");
    await vi.waitFor(() => expect(h.transportOpenCalls).toBe(before + 1));

    h.connected = false;
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(h.transportOpenCalls).toBe(before + 2));
  });

  it("does not touch the relay when it is still connected", async () => {
    h.nextApproval = never;
    const pending = createWalletConnectConnector("project").connect();
    pending.catch(() => undefined);
    await vi.waitFor(() => expect(h.openModalCalls).toBe(1));
    setVisibility("hidden");
    setVisibility("visible");
    await new Promise((r) => setTimeout(r, 5));
    expect(h.transportOpenCalls).toBe(0);
  });

  it("removes visibility listeners after the connect settles", async () => {
    const addDoc = vi.spyOn(document, "addEventListener");
    const removeDoc = vi.spyOn(document, "removeEventListener");
    const addWin = vi.spyOn(window, "addEventListener");
    const removeWin = vi.spyOn(window, "removeEventListener");
    await createWalletConnectConnector("project").connect();
    expect(addDoc.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
    expect(removeDoc.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
    expect(addWin.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
    expect(removeWin.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("gives the reopened relay a grace period after returning from HashPack before timing out", async () => {
    vi.useFakeTimers();
    let approve: (v: string) => void = () => undefined;
    h.nextApproval = () => new Promise<string | null>((resolve) => (approve = resolve));
    const connector = createWalletConnectConnector("project", { timeoutMs: 120_000, returnGraceMs: 8_000 });
    const pending = connector.connect();
    let outcome = "pending";
    pending.then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected"),
    );
    await vi.advanceTimersByTimeAsync(10);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(130_000); // deadline passes while user is in HashPack
    expect(outcome).toBe("pending");
    h.connected = false;
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(outcome).toBe("pending");
    expect(h.transportOpenCalls).toBeGreaterThan(0);
    approve("0.0.1234"); // relay delivers the approval during the grace window
    await vi.advanceTimersByTimeAsync(10);
    expect(outcome).toBe("resolved");
    await expect(pending).resolves.toMatchObject({ accountId: "0.0.1234" });
  });

  it("still times out after the grace period if no approval arrives", async () => {
    vi.useFakeTimers();
    h.nextApproval = never;
    const connector = createWalletConnectConnector("project", { timeoutMs: 120_000, returnGraceMs: 8_000 });
    const pending = connector.connect();
    const result = expect(pending).rejects.toThrow(WALLET_CONNECT_TIMEOUT_MESSAGE);
    await vi.advanceTimersByTimeAsync(10);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(130_000);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(7_000);
    await vi.advanceTimersByTimeAsync(1_500);
    await result;
  });
});


describe("WalletConnect logout then second login", () => {
  it("disconnect clears the cached session so the next connect opens a fresh pairing", async () => {
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    expect(first.accountId).toBe("0.0.1234");
    h.pairings = [{ topic: "live-session", expiry: Math.floor(Date.now() / 1000) + 1000, active: true }];
    h.sessions = [{ topic: "s1", pairingTopic: "live-session" }];

    await first.disconnect();
    expect(h.disconnectAllCalls).toBeGreaterThan(0);
    expect(h.pairings).toEqual([]);

    h.account = "0.0.4321";
    const second = await connector.connect();
    expect(second.accountId).toBe("0.0.4321");
    expect(h.openModalCalls).toBe(2);
  });

  it("disconnect resolves even when disconnectAll throws or hangs, and the next connect pairs fresh", async () => {
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    h.disconnectAllThrows = true;
    await expect(first.disconnect()).resolves.toBeUndefined();

    h.disconnectAllThrows = false;
    h.disconnectAllHangs = true;
    vi.useFakeTimers();
    const again = first.disconnect();
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(again).resolves.toBeUndefined();
    vi.useRealTimers();
    h.disconnectAllHangs = false;

    // Even if the library still reports the old signer, the next connect must not reuse it.
    const instance = h.instances[0] as { signers: Array<{ getAccountId(): { toString(): string } }> };
    instance.signers = [{ getAccountId: () => ({ toString: () => "0.0.1234" }) }];
    h.account = "0.0.4321";
    const second = await connector.connect();
    expect(second.accountId).toBe("0.0.4321");
    expect(h.openModalCalls).toBe(2);
  });
});

  it("a disconnectAll that outlives its timeout cannot wipe the next login's session", async () => {
    vi.useFakeTimers();
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    expect(first.accountId).toBe("0.0.1234");

    h.deferDisconnectAll = true;
    const logout = first.disconnect();
    await vi.advanceTimersByTimeAsync(7_000); // logout returns after its budget
    await expect(logout).resolves.toBeUndefined();
    expect(h.pendingDisconnectAll.length).toBeGreaterThan(0);

    h.account = "0.0.4321";
    const secondPending = connector.connect();
    await vi.advanceTimersByTimeAsync(7_000);
    const second = await secondPending;
    expect(second.accountId).toBe("0.0.4321");
    type Instance = { signers: Array<{ getAccountId(): { toString(): string } }> };
    const active = h.instances.at(-1) as Instance;
    expect(active.signers.map((signer) => signer.getAccountId().toString())).toEqual(["0.0.4321"]);

    // The old logout's disconnectAll finally settles and clears its own instance.
    for (const resolve of h.pendingDisconnectAll.splice(0)) resolve();
    await vi.advanceTimersByTimeAsync(10);

    expect(active.signers.map((signer) => signer.getAccountId().toString())).toEqual(["0.0.4321"]);
    const old = h.instances[0] as Instance;
    expect(old).not.toBe(active);
    expect(old.signers).toEqual([]);
  });

describe("PR #38 review: logout storage cleanup vs slow disconnectAll", () => {
  it("B1: stored sessions are cleared before a pending disconnectAll settles, and a reload does not restore the logged-out session", async () => {
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    h.pairings = [{ topic: "live-session", expiry: Math.floor(Date.now() / 1000) + 1000, active: true }];
    h.sessions = [{ topic: "s1", pairingTopic: "live-session" }];

    h.deferDisconnectAll = true;
    const logout = first.disconnect();
    // Let the synchronous start of logout run, but keep disconnectAll pending.
    await Promise.resolve();
    await Promise.resolve();
    expect(h.pendingDisconnectAll.length).toBe(1);
    expect(h.sessions).toEqual([]);
    expect(h.deletedSessions).toContain("s1");

    // Simulated reload 1s into the slow logout: a fresh connector restores from storage.
    resetWalletConnectStateForTests();
    h.restoreSessionsOnInit = true;
    const reloaded = createWalletConnectConnector("project");
    expect(await reloaded.restore()).toBeNull();

    for (const resolve of h.pendingDisconnectAll.splice(0)) resolve();
    await logout;
  });

  it("B1: even if the stored-session delete has not landed, the persisted logout marker blocks restore", async () => {
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    h.deferDisconnectAll = true;
    const logout = first.disconnect();
    await Promise.resolve();
    // Simulate IndexedDB still holding the old session after reload.
    h.sessions = [{ topic: "s1" }];
    resetWalletConnectStateForTests();
    h.restoreSessionsOnInit = true;
    expect(await createWalletConnectConnector("project").restore()).toBeNull();
    for (const resolve of h.pendingDisconnectAll.splice(0)) resolve();
    await logout;
  });

  it("B2: a login during a slow logout keeps its stored session and signer when the old disconnectAll settles", async () => {
    vi.useFakeTimers();
    const connector = createWalletConnectConnector("project");
    const first = await connector.connect();
    h.sessions = [{ topic: "s1" }];
    h.pairings = [{ topic: "p1", expiry: Math.floor(Date.now() / 1000) + 1000, active: true }];

    h.deferDisconnectAll = true;
    const logout = first.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sessions).toEqual([]);

    // Re-login as account B while the old disconnectAll is still pending.
    h.account = "0.0.4321";
    const secondPending = connector.connect();
    await vi.advanceTimersByTimeAsync(10);
    const second = await secondPending;
    expect(second.accountId).toBe("0.0.4321");
    h.sessions = [{ topic: "s2-new-login" }];
    h.pairings = [{ topic: "p2-new-login", expiry: Math.floor(Date.now() / 1000) + 1000, active: true }];

    // Old logout hits its budget and then its disconnectAll finally settles.
    await vi.advanceTimersByTimeAsync(7_000);
    for (const resolve of h.pendingDisconnectAll.splice(0)) resolve();
    await vi.advanceTimersByTimeAsync(10);
    await expect(logout).resolves.toBeUndefined();

    expect(h.sessions).toEqual([{ topic: "s2-new-login" }]);
    expect(h.deletedSessions).not.toContain("s2-new-login");
    expect(h.pairings.map((p) => p.topic)).toEqual(["p2-new-login"]);
    type Instance = { signers: Array<{ getAccountId(): { toString(): string } }> };
    const active = h.instances.at(-1) as Instance;
    expect(active.signers.map((s) => s.getAccountId().toString())).toEqual(["0.0.4321"]);

    // Reload after that still restores account B.
    resetWalletConnectStateForTests();
    h.restoreSessionsOnInit = true;
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).toBe("0.0.4321");
  });
});

describe("wallet-connect signMessage response formats and iOS relay resume", () => {
  async function restoredSession() {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "s1" }];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored).not.toBeNull();
    return restored!;
  }

  it("accepts HashPack mobile response shapes without throwing", async () => {
    const { extractWalletSignature } = await import("../src/adapters/wallet-connect.js");
    expect(extractWalletSignature("AQID")).toBe("AQID");
    expect(extractWalletSignature({ signatureMap: "AQID" })).toBe("AQID");
    expect(extractWalletSignature({ signature: "AQID" })).toBe("AQID");
    expect(extractWalletSignature({ result: { signatureMap: "AQID" } })).toBe("AQID");
    expect(extractWalletSignature(new Uint8Array([1, 2, 3]))).toBe("AQID");
    expect(extractWalletSignature({ type: "Buffer", data: [1, 2, 3] })).toBe("AQID");
    expect(extractWalletSignature({})).toBeNull();
    expect(extractWalletSignature(null)).toBeNull();

    const session = await restoredSession();
    type Inst = { signMessage: () => Promise<unknown> };
    const inst = h.instances.at(-1) as Inst;
    for (const shape of [{ signatureMap: "AQID" }, "AQID", { signature: "AQID" }, { result: { signatureMap: "AQID" } }]) {
      inst.signMessage = async () => shape;
      await expect(session.signMessage("bind")).resolves.toEqual({ signatureMapB64url: "AQID" });
    }
    inst.signMessage = async () => ({ unexpected: true });
    await expect(session.signMessage("bind")).rejects.toThrow(/could not normalize/);
  });

  it("nudges a suspended relay socket when the page returns while signMessage is pending", async () => {
    const session = await restoredSession();
    type Inst = { signMessage: () => Promise<unknown> };
    const inst = h.instances.at(-1) as Inst;
    let resolveSign: ((value: unknown) => void) | null = null;
    inst.signMessage = () =>
      new Promise((resolve) => {
        resolveSign = resolve;
      });
    h.connected = false;
    h.transportOpenCalls = 0;
    const pending = session.signMessage("bind");
    // signMessage first reopens a suspended relay before sending the request.
    await vi.waitFor(() => expect(h.transportOpenCalls).toBe(1));
    await vi.waitFor(() => expect(resolveSign).not.toBeNull());
    h.connected = false;
    setVisibility("hidden");
    expect(h.transportOpenCalls).toBe(1);
    setVisibility("visible");
    await vi.waitFor(() => expect(h.transportOpenCalls).toBeGreaterThan(0));
    resolveSign!({ signatureMap: "AQID" });
    await expect(pending).resolves.toEqual({ signatureMapB64url: "AQID" });
  });
});


describe("HashPack dApp metadata and hedera_signMessage payload", () => {
  it("advertises Gram with the page origin and an absolute HTTPS PNG icon", async () => {
    const { gramWalletConnectMetadata } = await import("../src/adapters/wallet-connect.js");
    expect(gramWalletConnectMetadata("https://app.usegram.app")).toEqual({
      name: "Gram",
      description: "Wallet-to-wallet chat on Hedera mainnet",
      url: "https://app.usegram.app",
      icons: ["https://app.usegram.app/icon-512-v2.png"],
    });
    // No origin at all (non-browser) falls back to production.
    expect(gramWalletConnectMetadata("").url).toBe("https://app.usegram.app");
    expect(gramWalletConnectMetadata("null").url).toBe("https://app.usegram.app");
    expect(gramWalletConnectMetadata("http://localhost:5173").url).toBe("http://localhost:5173");
    for (const icon of gramWalletConnectMetadata().icons) {
      expect(icon).toMatch(/^https:\/\/.+\.png$/);
    }
  });

  it("passes that metadata to DAppConnector, including when a stored session is restored", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "s1" }];
    await createWalletConnectConnector("project").restore();
    const inst = h.instances.at(-1) as { ctorArgs: unknown[] };
    expect(inst.ctorArgs[0]).toEqual({
      name: "Gram",
      description: "Wallet-to-wallet chat on Hedera mainnet",
      url: window.location.origin,
      icons: ["https://app.usegram.app/icon-512-v2.png"],
    });
    expect(inst.ctorArgs[3]).toContain("hedera_signMessage");
    expect(inst.ctorArgs[5]).toEqual(["hedera:mainnet"]);
  });

  it("sends hedera_signMessage with signerAccountId hedera:mainnet:0.0.x and the plain-text message", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "s1" }];
    h.account = "0.0.10857167";
    const session = await createWalletConnectConnector("project").restore();
    const inst = h.instances.at(-1) as { signMessage: (p: unknown) => Promise<unknown>; signCalls: unknown[] };
    inst.signMessage = async (p: unknown) => {
      inst.signCalls.push(p);
      return { signatureMap: "AQID" };
    };
    const message = "gram: link device\nv: 1\nnetwork: mainnet\naccount: 0.0.10857167";
    await session!.signMessage(message);
    expect(inst.signCalls).toEqual([{ signerAccountId: "hedera:mainnet:0.0.10857167", message }]);
    const sent = inst.signCalls[0] as { message: string };
    expect(sent.message).toBe(message);
    expect(sent.message.startsWith("gram: link device")).toBe(true);
  });

  it("maps a HashPack rejection and a timeout to clear retry messages", async () => {
    const { describeSignFailure, WALLET_SIGN_REJECTED_MESSAGE, WALLET_SIGN_TIMEOUT_MESSAGE } =
      await import("../src/adapters/wallet-connect.js");
    expect(describeSignFailure(new Error("USER_REJECT")).message).toBe(WALLET_SIGN_REJECTED_MESSAGE);
    expect(describeSignFailure(new Error("User rejected the request")).message).toBe(WALLET_SIGN_REJECTED_MESSAGE);
    expect(describeSignFailure(new Error(WALLET_CONNECT_TIMEOUT_MESSAGE)).message).toBe(WALLET_SIGN_TIMEOUT_MESSAGE);
    expect(describeSignFailure(new Error("Request expired")).message).toBe(WALLET_SIGN_TIMEOUT_MESSAGE);
  });

  it("does not send a sign request when the restored connector has no signer", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "s1" }];
    const session = await createWalletConnectConnector("project").restore();
    const inst = h.instances.at(-1) as { signers: unknown[]; signMessage: () => Promise<unknown>; signCalls: unknown[] };
    inst.signers = [];
    let called = 0;
    inst.signMessage = async () => {
      called += 1;
      return "AQID";
    };
    await expect(session!.signMessage("gram: link device")).rejects.toThrow(/not ready/);
    expect(called).toBe(0);
  });
});

describe("device-link retry: signer restore, relay reconnect, visibility", () => {
  async function restoredSession() {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "s1" }];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored).not.toBeNull();
    return restored!;
  }

  it("waits for a slowly restored signer instead of failing with 'not ready'", async () => {
    const session = await restoredSession();
    const inst = h.instances.at(-1) as { signers: unknown[]; signMessage: () => Promise<unknown> };
    const saved = inst.signers;
    inst.signers = [];
    let calls = 0;
    inst.signMessage = async () => {
      calls += 1;
      return { signatureMap: "AQID" };
    };
    setTimeout(() => {
      inst.signers = saved;
    }, 300);
    await expect(session.signMessage("gram: link device")).resolves.toEqual({ signatureMapB64url: "AQID" });
    expect(calls).toBe(1);
  });

  it("still reports 'not ready' when no signer ever appears, without sending a request", async () => {
    const { SIGNER_RESTORE_WAIT_MS } = await import("../src/adapters/wallet-connect.js");
    const session = await restoredSession();
    const inst = h.instances.at(-1) as { signers: unknown[] };
    inst.signers = [];
    let calls = 0;
    (inst as unknown as { signMessage: () => Promise<unknown> }).signMessage = async () => {
      calls += 1;
      return "AQID";
    };
    const started = Date.now();
    await expect(session.signMessage("gram: link device")).rejects.toThrow(/not ready/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(SIGNER_RESTORE_WAIT_MS - 50);
    expect(calls).toBe(0);
  }, 10_000);

  it("keeps a pending signature alive across hide/show and a relay disconnect then reconnect", async () => {
    const session = await restoredSession();
    const inst = h.instances.at(-1) as { signMessage: () => Promise<unknown> };
    let resolveSign: ((v: unknown) => void) | null = null;
    let calls = 0;
    inst.signMessage = () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveSign = resolve;
      });
    };
    const pending = session.signMessage("gram: link device");
    await vi.waitFor(() => expect(resolveSign).not.toBeNull());
    // User switches to HashPack: page hidden, relay socket suspended.
    setVisibility("hidden");
    h.connected = false;
    // User returns: relay reconnects, approval arrives.
    setVisibility("visible");
    await vi.waitFor(() => expect(h.transportOpenCalls).toBeGreaterThan(0));
    resolveSign!({ signatureMap: "AQID" });
    await expect(pending).resolves.toEqual({ signatureMapB64url: "AQID" });
    expect(calls).toBe(1);
  });

  it("does not time out a signature while the page is hidden in HashPack past 120s", async () => {
    vi.useFakeTimers();
    const session = await restoredSession();
    const inst = h.instances.at(-1) as { signMessage: () => Promise<unknown> };
    let resolveSign: ((v: unknown) => void) | null = null;
    inst.signMessage = () =>
      new Promise((resolve) => {
        resolveSign = resolve;
      });
    let outcome = "pending";
    const pending = session.signMessage("gram: link device").then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected"),
    );
    await vi.advanceTimersByTimeAsync(10);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(outcome).toBe("pending");
    setVisibility("visible");
    resolveSign!({ signatureMap: "AQID" });
    await pending;
    expect(outcome).toBe("resolved");
  });

  it("builds a HashPack deep link, falling back to the universal link", async () => {
    const { hashPackDeepLink, HASHPACK_APP_LINK } = await import("../src/adapters/wallet-connect.js");
    localStorage.removeItem("WALLETCONNECT_DEEPLINK_CHOICE");
    expect(hashPackDeepLink(null)).toBe(HASHPACK_APP_LINK);
    expect(
      hashPackDeepLink({
        signers: [],
        walletConnectClient: {
          session: {
            getAll: () => [{ topic: "s", peer: { metadata: { redirect: { universal: "https://link.hashpack.app" } } } }],
          },
        },
      } as never),
    ).toBe("https://link.hashpack.app");
  });
});

describe("fresh pairing from Reconnect wallet", () => {
  it("drops an existing session and opens a new pairing", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [{ topic: "stale" }];
    const connector = createWalletConnectConnector("project");
    await connector.restore();
    expect(h.openModalCalls).toBe(0);
    const next = await connector.reconnect!();
    expect(next.accountId).toBe(h.account);
    expect(h.openModalCalls).toBe(1);
    expect(h.deletedSessions).toContain("stale");
  });
});

describe("Add another wallet pairing", () => {
  beforeEach(() => {
    resetWalletConnectStateForTests();
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    h.sessions = [];
    h.pairings = [];
    h.deletedSessions = [];
    h.disconnectAllCalls = 0;
    h.connectUriCalls = 0;
    h.openModalCalls = 0;
    h.restoreSessionsOnInit = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pairs a new account without reusing or disconnecting the current session", async () => {
    const connector = createWalletConnectConnector("test-project");
    const first = await connector.connect();
    expect(first.accountId).toBe("0.0.1234");
    h.sessions = [{ topic: "session-current" }];
    const inst = h.instances[h.instances.length - 1] as { signers: Array<{ getAccountId(): { toString(): string } }> };
    inst.signers = [{ getAccountId: () => ({ toString: () => "0.0.1234" }) }];

    // connector.connect() reuses the existing session (the old Add-wallet bug).
    expect((await connector.connect()).accountId).toBe("0.0.1234");

    prepareAdditionalWalletPairing();
    await vi.waitFor(() => expect(h.connectUriCalls).toBe(1));
    const added = await connectAdditionalWallet();
    expect(added.accountId).toBe("0.0.9690555");
    expect(h.disconnectAllCalls).toBe(0);
    expect(h.deletedSessions).toHaveLength(0);
    expect(inst.signers.map((x) => x.getAccountId().toString())).toContain("0.0.1234");
  });

  it("does not request a wallet signature when the pre-request check aborts", async () => {
    const connector = createWalletConnectConnector("project");
    const session = await connector.connect();
    if (!isHederaWalletSession(session)) throw new Error("expected a Hedera wallet session");
    h.sessions = [
      {
        topic: "session",
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      } as { topic: string },
    ];
    h.executeCalls = 0;
    await expect(
      session.executeTransaction(new Uint8Array([1, 2, 3]), {
        beforeRequest: () => {
          throw new Error("Payment NOT sent. No wallet request was made.");
        },
      }),
    ).rejects.toThrow(/Payment NOT sent/);
    expect(h.executeCalls).toBe(0);
  });

  it("starts a fresh pairing on tap when none was prepared", async () => {
    const connector = createWalletConnectConnector("test-project");
    await connector.connect();
    const added = await connectAdditionalWallet();
    expect(added.accountId).toBe("0.0.9690555");
    expect(h.connectUriCalls).toBe(1);
  });
});

describe("HashPack in-frame connect wrappers", () => {
  const originalTop = Object.getOwnPropertyDescriptor(window, "top");

  const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
  let frameParent: { postMessage: ReturnType<typeof vi.fn> } = { postMessage: vi.fn() };

  function frameAs(origin: string, answer = true) {
    frameParent = { postMessage: vi.fn() };
    Object.defineProperty(window, "top", { configurable: true, get: () => frameParent });
    Object.defineProperty(window, "parent", { configurable: true, value: frameParent });
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: [origin],
    });
    if (answer) {
      queueMicrotask(() => {
        const event = new MessageEvent("message", {
          data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
          origin,
        });
        Object.defineProperty(event, "source", { value: frameParent });
        window.dispatchEvent(event);
      });
    }
  }

  afterEach(() => {
    if (originalTop) Object.defineProperty(window, "top", originalTop);
    if (originalParent) Object.defineProperty(window, "parent", originalParent);
    vi.useRealTimers();
  });

  it("times out the in-frame connect through the shared approval timeout", async () => {
    frameAs("https://wallet.hashpack.app");
    vi.useFakeTimers();
    h.nextExtension = () => new Promise<string | null>(() => undefined);
    const connector = createWalletConnectConnector("project", { timeoutMs: 1_000 });
    const pending = expect(connector.connect()).rejects.toThrow(WALLET_CONNECT_TIMEOUT_MESSAGE);
    await vi.advanceTimersByTimeAsync(5_200);
    await pending;
    expect(h.connectExtensionCalls).toBe(1);
    expect(h.openModalCalls).toBe(0);
  });

  it("shares one in-frame pairing between concurrent connect taps", async () => {
    frameAs("https://wallet.hashpack.app");
    const connector = createWalletConnectConnector("project");
    const [a, b] = await Promise.all([connector.connect(), connector.connect()]);
    expect(a.accountId).toBe("0.0.1234");
    expect(b.accountId).toBe("0.0.1234");
    expect(h.connectExtensionCalls).toBe(1);
    expect(h.openModalCalls).toBe(0);
  });

  it("discards a late in-frame approval after logout", async () => {
    const connector = createWalletConnectConnector("project", { timeoutMs: 120_000 });
    const first = await connector.connect();
    await first.disconnect();

    frameAs("https://wallet.hashpack.app");
    let approve: (value: string) => void = () => undefined;
    h.nextExtension = () => new Promise<string | null>((resolve) => (approve = resolve));
    const pending = connector.connect();
    const rejected = expect(pending).rejects.toThrow(/cancelled by logging out/);
    await vi.waitFor(() => expect(h.connectExtensionCalls).toBe(1));
    await first.disconnect();
    approve("0.0.7777");
    await rejected;
    const instance = h.instances.at(-1) as { signers: unknown[] };
    expect(instance.signers).toEqual([]);
  });

  it("uses the in-frame path for an arbitrary https parent that answers", async () => {
    frameAs("https://dapp.example");
    const connector = createWalletConnectConnector("project");
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.connectExtensionCalls).toBe(1);
    expect(h.openModalCalls).toBe(0);
  });

  it("uses the in-frame path for an opaque parent that answers", async () => {
    frameAs("null");
    const connector = createWalletConnectConnector("project");
    await connector.connect();
    expect(h.connectExtensionCalls).toBe(1);
    expect(h.openModalCalls).toBe(0);
  });

  it("ignores an iframe response that is not from window.parent", async () => {
    frameAs("https://dapp.example", false);
    queueMicrotask(() => {
      const event = new MessageEvent("message", {
        data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
        origin: "https://dapp.example",
      });
      Object.defineProperty(event, "source", { value: {} });
      window.dispatchEvent(event);
    });
    vi.useFakeTimers();
    const connector = createWalletConnectConnector("project");
    const pending = connector.connect();
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(h.connectExtensionCalls).toBe(0);
    expect(h.openModalCalls).toBe(1);
  });

  it("does not auto-connect in frame when nothing answers", async () => {
    frameAs("https://dapp.example", false);
    vi.useFakeTimers();
    const connector = createWalletConnectConnector("project");
    const pending = connector.connect();
    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(h.connectExtensionCalls).toBe(0);
    expect(h.openModalCalls).toBe(1);
  });
});
