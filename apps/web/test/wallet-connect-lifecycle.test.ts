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
    delaySignersMs: 0,
    openModalCalls: 0,
    connectUriCalls: 0,
    lastConnectUriTopic: undefined as string | undefined,
    sessionListeners: new Map<string, Array<(payload: { topic?: string }) => void>>(),
    extendCalls: [] as string[],
    hashpackDesktop: false,
    connectExtensionCalls: 0,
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
    extensions: Array<{ id: string; available?: boolean; availableInIframe?: boolean }> = [];
    constructor() {
      h.instances.push(this);
      if (h.hashpackDesktop) {
        this.extensions = [
          { id: "gjagmgiddbbciopjhllkdnddhcglnemk", available: true, availableInIframe: false },
        ];
      }
    }
    async init() {
      if (h.restoreSessionsOnInit && h.sessions.length > 0) {
        const restored = h.sessions.flatMap((session) => {
          const accounts = session.namespaces?.hedera?.accounts ?? ["hedera:mainnet:" + h.account];
          return accounts.map((raw) => ({
            topic: session.topic,
            getAccountId: () => ({ toString: () => raw.split(":").pop() ?? h.account }),
            getLedgerId: () => ({ toString: () => (raw.includes("testnet") ? "testnet" : "mainnet") }),
          }));
        });
        for (const extra of h.extraSigners) {
          restored.unshift({
            topic: extra.topic,
            getAccountId: () => ({ toString: () => extra.account }),
            getLedgerId: () => ({ toString: () => "mainnet" as const }),
          });
        }
        if (h.delaySignersMs > 0) {
          setTimeout(() => {
            this.signers = restored;
          }, h.delaySignersMs);
        } else {
          this.signers = restored;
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
    async connectExtension() {
      h.connectExtensionCalls += 1;
      return this.openModal();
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
  cleanupStalePairings,
  createWalletConnectConnector,
  openHashPackForConnect,
  prepareConnectPairing,
  resetWalletConnectStateForTests,
  sessionState,
  HistoryBackupSignError,
  createWalletGesture,
  signHistoryBackupMessage,
  signLoginMessage,
} from "../src/adapters/wallet-connect.js";
import { buildWalletSigninMessage, deriveDeviceId } from "@gram/protocol";
import { signTestBinding } from "./wallet-sign-fixture.js";

const LOGIN_KEY = "11".repeat(32);
const LOGIN_DEVICE = deriveDeviceId(
  Uint8Array.from(LOGIN_KEY.match(/../g)!.map((byte) => Number.parseInt(byte, 16))),
);

function loginChallenge(account: string) {
  return buildWalletSigninMessage({
    domain: "app.usegram.app",
    network: "mainnet",
    account,
    deviceId: LOGIN_DEVICE,
    deviceSigningKeyHex: LOGIN_KEY,
    inboxTopic: "0.0.10",
    dirTopic: "0.0.11",
    revokeDeviceId: null,
    revokeDeviceSigningKeyHex: null,
    issuedAt: "2027-01-02T00:00:00Z",
    authExpiresAt: "2027-01-02T00:05:00Z",
    expiresAt: "2027-06-01T00:00:00Z",
    nonce: "cd".repeat(16),
  });
}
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
  h.delaySignersMs = 0;
  h.openModalCalls = 0;
  h.connectUriCalls = 0;
  h.lastConnectUriTopic = undefined;
  h.sessionListeners = new Map();
  h.extendCalls = [];
  h.hashpackDesktop = false;
  h.connectExtensionCalls = 0;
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

  it("does not restore a testnet session", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "testnet",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:testnet:0.0.1234"] } },
      },
    ];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored).toBeNull();
    expect(h.openModalCalls).toBe(0);
    expect(h.signCalls).toEqual([]);
  });

  it("does not restore an expired mainnet session", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "expired",
        expiry: Math.floor(Date.now() / 1000) - 10,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored).toBeNull();
    expect(h.openModalCalls).toBe(0);
    expect(h.signCalls).toEqual([]);
  });

  it("does not restore a session whose signer account does not match the session", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "other-account",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.9999"] } },
      },
    ];
    h.extraSigners = [{ topic: "other-account", account: "0.0.1234" }];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).not.toBe("0.0.1234");
    expect(h.openModalCalls).toBe(0);
    expect(h.signCalls).toEqual([]);
  });

  it("restores the mainnet session when a testnet session is stored beside it", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "testnet",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:testnet:0.0.9999"] } },
      },
      {
        topic: "mainnet",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(0);
  });

  it("restores the mainnet signer that init loaded, without polling", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "ready-signer",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    const started = Date.now();
    const restored = await createWalletConnectConnector("project").restore();
    expect(restored?.accountId).toBe("0.0.1234");
    expect(Date.now() - started).toBeLessThan(500);
    expect(h.openModalCalls).toBe(0);
    expect(h.signCalls).toEqual([]);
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
    await expect(signTestBinding(session)).resolves.toMatchObject({ signatureMapB64url: "AQID" });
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
    await signLoginMessage("0.0.1234", loginChallenge("0.0.1234"));
    expect(h.signCalls.at(-1)).toEqual({
      signerAccountId: "hedera:mainnet:0.0.1234",
      message: loginChallenge("0.0.1234"),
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
    const first = signTestBinding(session);
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    const retry = signTestBinding(session);
    await Promise.resolve();
    expect(h.signCalls).toHaveLength(1);
    release!();
    await expect(first).resolves.toMatchObject({ signatureMapB64url: "AQID" });
    await expect(retry).resolves.toMatchObject({ signatureMapB64url: "AQID" });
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
    const pending = signTestBinding(session);
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    setVisibility("hidden");
    setVisibility("visible");
    window.dispatchEvent(new Event("focus"));
    release!();
    await expect(pending).resolves.toMatchObject({ signatureMapB64url: "AQID" });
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
    const pending = signTestBinding(session);
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    await connector.disconnect?.("0.0.1234");
    h.account = "0.0.4321";
    release!();
    await expect(pending).rejects.toThrow(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
  });

  it("reconnects only the requested account with a fresh pairing", async () => {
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
    expect(h.openModalCalls).toBe(1);
    expect(h.deletedSessions).toContain("live");
    expect(sessionState("0.0.1234")).toBe("live");
  });

  it("pairs the requested account when another account is already connected", async () => {
    const connector = createWalletConnectConnector("project");
    h.account = "0.0.100";
    await connector.connect();
    h.sessions = [
      {
        topic: "session-a",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.100"] } },
      },
    ];
    const instance = h.instances.at(-1) as {
      signers: Array<{ topic?: string; getAccountId(): { toString(): string } }>;
    };
    instance.signers = [{ topic: "session-a", getAccountId: () => ({ toString: () => "0.0.100" }) }];
    h.account = "0.0.200";
    const next = await connector.reconnect!("0.0.200");
    expect(next.accountId).toBe("0.0.200");
    expect(h.openModalCalls).toBe(2);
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

describe("history-backup signHistoryBackupMessage", () => {
  it("is documented as a user-gesture-only API and rejects background calls", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src/adapters/wallet-connect.ts"), "utf8");
    expect(source).toMatch(/Create `gesture` with/);
    expect(source).toMatch(/Never call this from background work/);
    expect(source).not.toMatch(/buildHistoryBackupUnlockText/);
    expect(source).not.toMatch(/@gram\/crypto/);
    await createWalletConnectConnector("project").connect();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: undefined,
    });
    await expect(
      signHistoryBackupMessage("0.0.1234", { createdAt: Date.now() }, "gram: history-backup v1\naccount: 0.0.1234"),
    ).rejects.toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
    expect(h.signCalls).toEqual([]);
  });

  it("signs only backup text and rejects binding, revocation, and login text before a wallet request", async () => {
    await createWalletConnectConnector("project").connect();
    const backup = "gram: history-backup v1\naccount: 0.0.1234\nnetwork: hedera:mainnet";
    const gesture = createWalletGesture("0.0.1234", "history-backup");
    const raw = await signHistoryBackupMessage("0.0.1234", gesture, backup);
    expect(raw).toBeInstanceOf(Uint8Array);
    expect(Array.from(raw)).toEqual([1, 2, 3]);
    expect(h.signCalls.at(-1)?.message).toBe(backup);
    await expect(signHistoryBackupMessage("0.0.1234", gesture, backup)).rejects.toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);

    const rejected = [
      "gram: link device\nv: 1\naccount: 0.0.1234",
      "gram: revoke device\nv: 1\naccount: 0.0.1234",
      "gram: sign in and link device\nv: 2\naccount: 0.0.1234",
      "gram: history-backup v1\naccount: 0.0.1234\ngram: link device",
      "gram: history-backup v1",
      "gram: history-backup v1\naccount: 0.0.1234\u00e9",
    ];
    for (const text of rejected) {
      const before = h.signCalls.length;
      await expect(signHistoryBackupMessage("0.0.1234", createWalletGesture("0.0.1234", "history-backup"), text)).rejects.toBeInstanceOf(
        HistoryBackupSignError,
      );
      expect(h.signCalls).toHaveLength(before);
    }
  });

  it("rejects a login call whose header is not a known Gram header", async () => {
    await createWalletConnectConnector("project").connect();
    await expect(signLoginMessage("0.0.1234", "server built login")).rejects.toThrow(/canonical v2 challenge/);
  });
});

describe("WalletConnect review follow-ups", () => {
  it("clears an in-flight signature on disconnect so the next sign is not wedged", async () => {
    const connector = createWalletConnectConnector("project");
    const session = await connector.connect();
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = signTestBinding(session);
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    await connector.disconnect?.("0.0.1234");
    await expect(pending).rejects.toThrow(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
    h.signGate = null;
    const again = await connector.connect();
    await expect(signTestBinding(again)).resolves.toMatchObject({ signatureMapB64url: "AQID" });
    release?.();
  });

  it("honors AbortSignal while a signature is in flight and frees the slot", async () => {
    const session = await createWalletConnectConnector("project").connect();
    h.signGate = () => new Promise(() => undefined);
    const abort = new AbortController();
    const pending = signLoginMessage("0.0.1234", loginChallenge("0.0.1234"), { signal: abort.signal });
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    h.signGate = null;
    await expect(signTestBinding(session)).resolves.toMatchObject({ signatureMapB64url: "AQID" });
  });

  it("does not match or disconnect a session with empty Hedera accounts", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "empty",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: [] } },
      },
      {
        topic: "keep",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.200"] } },
      },
    ];
    h.account = "0.0.200";
    const connector = createWalletConnectConnector("project");
    await connector.restore();
    await connector.disconnect?.("0.0.100");
    expect(h.deletedSessions).not.toContain("empty");
    expect(h.deletedSessions).not.toContain("keep");
    expect(h.sessions.map((session) => session.topic).sort()).toEqual(["empty", "keep"]);
  });

  it("prunes an expiry-less pairing after the bounded age and keeps a young pending pairing", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    sessionStorage.setItem("gram-wc-pairing-seen:old-no-expiry", String(now - 6 * 60_000));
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
    h.pairings = [
      { topic: "old-no-expiry", expiry: 0, active: false },
      { topic: "pending-no-expiry", expiry: 0, active: false },
    ];
    sessionStorage.setItem("gram-wc-pending-pairing", "pending-no-expiry");
    await cleanupStalePairings(connector as never);
    expect(h.disconnectedPairings).toEqual(["old-no-expiry"]);
    expect(h.pairings.map((pairing) => pairing.topic)).toEqual(["pending-no-expiry"]);
  });

  it("connects the desktop HashPack extension instead of opening the modal", async () => {
    h.hashpackDesktop = true;
    const session = await createWalletConnectConnector("project").connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.connectExtensionCalls).toBe(1);
  });

  it("falls back to the modal when an extension id only contains hashpack", async () => {
    h.hashpackDesktop = false;
    const connector = createWalletConnectConnector("project");
    const pending = connector.connect();
    await vi.waitFor(() => expect(h.instances.length).toBeGreaterThan(0));
    const inst = h.instances.at(-1) as {
      extensions: Array<{ id: string; available?: boolean; availableInIframe?: boolean }>;
    };
    inst.extensions = [{ id: "evil-hashpack-clone", available: true, availableInIframe: false }];
    const session = await pending;
    expect(session.accountId).toBe("0.0.1234");
    expect(h.connectExtensionCalls).toBe(0);
    expect(h.openModalCalls).toBe(1);
  });

  it("waits for a prepared pairing URI on mobile instead of opening HashPack with no URI", async () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)");
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "project");
    try {
      const session = await createWalletConnectConnector("project").connect();
      expect(session.accountId).toBe("0.0.1234");
      expect(h.connectUriCalls).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not abort an in-flight login signature when the page is backgrounded", async () => {
    await createWalletConnectConnector("project").connect();
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const abort = new AbortController();
    const pending = signLoginMessage("0.0.1234", loginChallenge("0.0.1234"), { signal: abort.signal });
    await vi.waitFor(() => expect(h.signCalls).toHaveLength(1));
    setVisibility("hidden");
    setVisibility("visible");
    expect(abort.signal.aborted).toBe(false);
    release!();
    await expect(pending).resolves.toMatchObject({ signatureMapB64url: "AQID" });
  });

  it("opens HashPack only once when Connect fires the deep link twice in one tap", async () => {
    setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)");
    const hrefs: string[] = [];
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        set href(value: string) {
          hrefs.push(value);
        },
        get href() {
          return "https://app.usegram.app/connect";
        },
        origin: "https://app.usegram.app",
      },
    });
    expect(openHashPackForConnect()).toBe(false);
    expect(openHashPackForConnect()).toBe(false);
    expect(hrefs).toHaveLength(0);
  });
});
