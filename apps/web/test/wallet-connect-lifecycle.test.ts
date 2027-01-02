import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    instances: [] as unknown[],
    pairings: [] as { topic: string; expiry: number; active: boolean }[],
    sessions: [] as Array<{
      topic: string;
      pairingTopic?: string;
      expiry?: number;
      namespaces?: { hedera?: { accounts?: string[] } };
    }>,
    deletedSessions: [] as string[],
    disconnectedPairings: [] as string[],
    restoreSessionsOnInit: false,
    pingCalls: 0,
    pingMode: "ignore" as "ack" | "ignore",
    signCalls: [] as Array<{ signerAccountId: string; message: string }>,
    signGate: null as null | (() => Promise<void>),
    account: "0.0.1234",
    extraSigners: [] as Array<{ topic: string; account: string }>,
    openModalCalls: 0,
    connectUriCalls: 0,
    lastConnectUriTopic: undefined as string | undefined,
    sessionListeners: new Map<string, Array<(payload: { topic?: string }) => void>>(),
    extendCalls: [] as string[],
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
      if (h.restoreSessionsOnInit && h.sessions.length > 0) {
        this.signers = h.sessions.flatMap((session) => {
          const accounts = session.namespaces?.hedera?.accounts ?? ["hedera:mainnet:" + h.account];
          return accounts.map((raw) => ({
            topic: session.topic,
            getAccountId: () => ({ toString: () => raw.split(":").pop() ?? h.account }),
            getLedgerId: () => ({ toString: () => (raw.includes("testnet") ? "testnet" : "mainnet") }),
          }));
        });
        for (const extra of h.extraSigners) {
          this.signers.unshift({
            topic: extra.topic,
            getAccountId: () => ({ toString: () => extra.account }),
          });
        }
      }
      this.walletConnectClient = {
        session: {
          getAll: () => h.sessions,
          delete: async (topic: string) => {
            h.deletedSessions.push(topic);
            h.sessions = h.sessions.filter((session) => session.topic !== topic);
          },
        },
        ping: async () => {
          h.pingCalls += 1;
          if (h.pingMode === "ignore") await new Promise(() => undefined);
        },
        extend: async ({ topic }: { topic: string }) => {
          h.extendCalls.push(topic);
        },
        on: (event: string, listener: (payload: { topic?: string }) => void) => {
          const list = h.sessionListeners.get(event) ?? [];
          list.push(listener);
          h.sessionListeners.set(event, list);
        },
        core: {
          pairing: {
            getPairings: () => h.pairings,
            disconnect: async ({ topic }: { topic: string }) => {
              h.disconnectedPairings.push(topic);
              h.pairings = h.pairings.filter((pairing) => pairing.topic !== topic);
            },
            pairings: {
              delete: async (topic: string) => {
                h.pairings = h.pairings.filter((pairing) => pairing.topic !== topic);
              },
            },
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
      h.openModalCalls += 1;
      const pairingTopic = "pairing-live";
      h.pairings = [{ topic: pairingTopic, expiry: Math.floor(Date.now() / 1000) + 300, active: true }];
      h.sessions = [
        {
          topic: "session-live",
          pairingTopic,
          expiry: Math.floor(Date.now() / 1000) + 3600,
          namespaces: { hedera: { accounts: ["hedera:mainnet:" + h.account] } },
        },
      ];
      this.signers = [
        {
          topic: "session-live",
          getAccountId: () => ({ toString: () => h.account }),
          getLedgerId: () => ({ toString: () => "mainnet" }),
        },
      ];
      return { topic: "session-live" };
    }
    async connectURI(pairingTopic?: string) {
      h.connectUriCalls += 1;
      h.lastConnectUriTopic = pairingTopic;
      return {
        uri: "wc:pairing-" + h.connectUriCalls,
        topic: pairingTopic ?? "pairing-prepared",
        approval: async () => ({
          topic: "session-live",
          namespaces: { hedera: { accounts: ["hedera:mainnet:" + h.account] } },
        }),
      };
    }
    async onSessionConnected() {
      this.signers = [
        {
          topic: "session-live",
          getAccountId: () => ({ toString: () => h.account }),
        },
      ];
    }
    async disconnectAll() {
      this.signers = [];
      h.sessions = [];
    }
    async signMessage(params: { signerAccountId: string; message: string }) {
      h.signCalls.push(params);
      if (h.signGate) await h.signGate();
      return { signatureMap: "AQID" };
    }
    async signAndExecuteTransaction() {
      return { transactionId: "0.0.1234@1.2" };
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
  HASHPACK_WC_UNIVERSAL_LINK,
  SIGN_REQUIRES_USER_GESTURE_MESSAGE,
  WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE,
  WALLET_SIGN_NON_ASCII_MESSAGE,
  cleanupStalePairings,
  createWalletConnectConnector,
  openHashPackForConnect,
  prepareConnectPairing,
  resetWalletConnectStateForTests,
  sessionState,
  signLoginMessage,
  signMessage,
} from "../src/adapters/wallet-connect.js";
import { isHederaWalletSession } from "../src/adapters/hedera-session.js";

function setUserAgent(value: string) {
  Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => value });
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  resetWalletConnectStateForTests();
  h.instances = [];
  h.pairings = [];
  h.sessions = [];
  h.deletedSessions = [];
  h.disconnectedPairings = [];
  h.restoreSessionsOnInit = false;
  h.pingCalls = 0;
  h.pingMode = "ignore";
  h.signCalls = [];
  h.signGate = null;
  h.account = "0.0.1234";
  h.extraSigners = [];
  h.openModalCalls = 0;
  h.connectUriCalls = 0;
  h.lastConnectUriTopic = undefined;
  h.sessionListeners = new Map();
  h.extendCalls = [];
  localStorage.removeItem("gram-wc-logged-out");
  sessionStorage.clear();
  setVisibility("visible");
  setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: true },
  });
});

afterEach(() => {
  vi.useRealTimers();
  resetWalletConnectStateForTests();
});

describe("WalletConnect lifecycle outcomes", () => {
  it("restores a stored pairing on reload without prompting or opening a modal", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "restored",
        pairingTopic: "pairing-restored",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    h.pairings = [{ topic: "pairing-restored", expiry: Math.floor(Date.now() / 1000) + 3600, active: true }];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(0);
    expect(h.signCalls).toEqual([]);
    expect(h.deletedSessions).toEqual([]);
  });

  it("does not prune a pairing that is still pending approval", async () => {
    const connector = {
      signers: [],
      walletConnectClient: {
        session: { getAll: () => [] },
        core: {
          pairing: {
            getPairings: () => h.pairings,
            disconnect: async ({ topic }: { topic: string }) => {
              h.disconnectedPairings.push(topic);
              h.pairings = h.pairings.filter((pairing) => pairing.topic !== topic);
            },
          },
        },
      },
    };
    h.pairings = [{ topic: "pending-approval", expiry: Math.floor(Date.now() / 1000) + 200, active: false }];
    await expect(cleanupStalePairings(connector as never)).resolves.toEqual([]);
    expect(h.disconnectedPairings).toEqual([]);
    expect(h.pairings.map((pairing) => pairing.topic)).toEqual(["pending-approval"]);
  });

  it("connects, restores, and signs when HashPack ignores ping", async () => {
    const connector = createWalletConnectConnector("project");
    const session = await connector.connect();
    expect(session.accountId).toBe("0.0.1234");
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    await expect(session.signMessage("gram: link device")).resolves.toEqual({ signatureMapB64url: "AQID" });
    expect(h.pingCalls).toBe(0);
    resetWalletConnectStateForTests();
    h.restoreSessionsOnInit = true;
    const restored = await connector.restore();
    expect(restored?.accountId).toBe("0.0.1234");
    expect(h.pingCalls).toBe(0);
  });

  it("picks the hedera:mainnet signer for the requested account, not signers[0]", async () => {
    h.restoreSessionsOnInit = true;
    h.account = "0.0.1234";
    h.extraSigners = [{ topic: "other", account: "0.0.9999" }];
    h.sessions = [
      {
        topic: "wanted",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
      {
        topic: "other",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.9999"] } },
      },
    ];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).toBe("0.0.9999");
    localStorage.setItem("gram-active-account-v1", "0.0.1234");
    resetWalletConnectStateForTests();
    h.restoreSessionsOnInit = true;
    const preferred = await createWalletConnectConnector("project").restore();
    expect(preferred?.accountId).toBe("0.0.1234");
    await signLoginMessage("0.0.1234", "gram login v2");
    expect(h.signCalls.at(-1)).toEqual({
      signerAccountId: "hedera:mainnet:0.0.1234",
      message: "gram login v2",
    });
  });

  it("does not send a second sign request when Try again happens while one is pending", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const first = session.signMessage("gram: link device");
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    const retry = session.signMessage("gram: link device");
    await Promise.resolve();
    expect(h.signCalls).toHaveLength(1);
    release!();
    await expect(first).resolves.toEqual({ signatureMapB64url: "AQID" });
    await expect(retry).resolves.toEqual({ signatureMapB64url: "AQID" });
    expect(h.signCalls).toHaveLength(1);
  });

  it("recovers a late signature after focus returns", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = session.signMessage("gram: link device");
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    setVisibility("hidden");
    setVisibility("visible");
    window.dispatchEvent(new Event("focus"));
    release!();
    await expect(pending).resolves.toEqual({ signatureMapB64url: "AQID" });
  });

  it("rejects a signature from a previous account after reconnect or account switch", async () => {
    const connector = createWalletConnectConnector("project");
    const session = await connector.connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = session.signMessage("gram: link device");
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    await connector.disconnect?.("0.0.1234");
    h.account = "0.0.4321";
    release!();
    await expect(pending).rejects.toThrow(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
  });

  it("reconnects only the requested account and does not cancel a live session", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "live",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    const connector = createWalletConnectConnector("project");
    await connector.restore();
    const next = await connector.reconnect!("0.0.1234");
    expect(next.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(0);
    expect(h.deletedSessions).toEqual([]);
    expect(sessionState("0.0.1234")).toBe("live");
  });

  it("opens HashPack with the universal pairing link synchronously on a mobile Connect tap", async () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)");
    const hrefs: string[] = [];
    const original = Object.getOwnPropertyDescriptor(window, "location");
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        href: "https://app.usegram.app/connect",
        origin: "https://app.usegram.app",
        assign: (value: string) => hrefs.push(value),
      },
    });
    Object.defineProperty(window.location, "href", {
      configurable: true,
      set: (value: string) => hrefs.push(value),
      get: () => "https://app.usegram.app/connect",
    });
    try {
      vi.stubEnv("VITE_REOWN_PROJECT_ID", "project");
      prepareConnectPairing();
      await vi.waitFor(() => expect(h.connectUriCalls).toBe(1));
      const opened = openHashPackForConnect();
      expect(opened).toBe(true);
      expect(hrefs[0]).toBe(`${HASHPACK_WC_UNIVERSAL_LINK}?uri=${encodeURIComponent("wc:pairing-1")}`);
    } finally {
      vi.unstubAllEnvs();
      if (original) Object.defineProperty(window, "location", original);
    }
  });

  it("clears only the deleted or expired session", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "keep",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
      {
        topic: "drop",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.9999"] } },
      },
    ];
    await createWalletConnectConnector("project").restore();
    const listeners = h.sessionListeners.get("session_delete") ?? [];
    expect(listeners.length).toBeGreaterThan(0);
    for (const listener of listeners) listener({ topic: "drop" });
    const expire = h.sessionListeners.get("session_expire") ?? [];
    expect(expire.length).toBeGreaterThan(0);
    const instance = h.instances.at(-1) as { signers: Array<{ topic?: string }> };
    expect(instance.signers.map((signer) => signer.topic)).toEqual(["keep"]);
  });
});

describe("history-backup signMessage", () => {
  it("is documented as a user-gesture-only API and rejects background calls", async () => {
    const source = await import("node:fs").then((fs) =>
      fs.readFileSync("/agent/repos/gram/apps/web/src/adapters/wallet-connect.ts", "utf8"),
    );
    expect(source).toMatch(/Call this only from a user gesture/);
    expect(source).toMatch(/Never call it from background work/);
    await createWalletConnectConnector("project").connect();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    await expect(signMessage("0.0.1234", new TextEncoder().encode("gram/history-backup/v1"))).rejects.toThrow(
      SIGN_REQUIRES_USER_GESTURE_MESSAGE,
    );
    expect(h.signCalls).toEqual([]);
  });

  it("rejects non-ASCII bytes and returns raw signature bytes for an ASCII message", async () => {
    await createWalletConnectConnector("project").connect();
    await expect(signMessage("0.0.1234", Uint8Array.from([0x67, 0x80]))).rejects.toThrow(WALLET_SIGN_NON_ASCII_MESSAGE);
    const raw = await signMessage("0.0.1234", new TextEncoder().encode("gram/history-backup/v1 0.0.1234 mainnet"));
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(Array.from(raw)).toEqual([1, 2, 3]);
    const login = await signLoginMessage("0.0.1234", "server built login");
    expect(login).toEqual({ signatureMapB64url: "AQID" });
    expect(h.signCalls.at(-1)?.message).toBe("server built login");
    expect(h.signCalls.at(-1)?.signerAccountId).toBe("hedera:mainnet:0.0.1234");
  });
});
