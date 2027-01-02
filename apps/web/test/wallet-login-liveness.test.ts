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
    restoreSessionsOnInit: false,
    pingCalls: 0,
    pingMode: "ignore" as "ack" | "ignore" | "unsupported" | "missing-session",
    executeCalls: 0,
    signCalls: 0,
    account: "0.0.1234",
    signDelayMs: 0,
    signGate: null as null | (() => Promise<void>),
  };
  return state;
});

vi.mock("@hiero-ledger/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hiero-ledger/sdk")>();
  return { ...actual, LedgerId: { MAINNET: "mainnet" } };
});

vi.mock("@hashgraph/hedera-wallet-connect", () => {
  class DAppConnector {
    signers: Array<{ topic?: string; getAccountId(): { toString(): string } }> = [];
    walletConnectClient: unknown;
    walletConnectModal = { closeModal: () => undefined };
    constructor() {
      h.instances.push(this);
    }
    async init() {
      if (h.restoreSessionsOnInit && h.sessions.length > 0) {
        this.signers = h.sessions.map((session) => ({
          topic: session.topic,
          getAccountId: () => ({ toString: () => h.account }),
        }));
      }
      const ping =
        h.pingMode === "unsupported"
          ? undefined
          : async () => {
              h.pingCalls += 1;
              if (h.pingMode === "ignore") await new Promise(() => undefined);
              if (h.pingMode === "missing-session") {
                throw new Error("No matching key. session topic not found");
              }
            };
      this.walletConnectClient = {
        session: {
          getAll: () => h.sessions,
          delete: async (topic: string) => {
            h.deletedSessions.push(topic);
            h.sessions = h.sessions.filter((session) => session.topic !== topic);
          },
        },
        ...(ping ? { ping } : {}),
        core: {
          pairing: {
            getPairings: () => h.pairings,
            disconnect: async ({ topic }: { topic: string }) => {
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
      const pairingTopic = "pairing-live";
      h.pairings = [{ topic: pairingTopic, expiry: Math.floor(Date.now() / 1000) + 300, active: true }];
      const topic = "session-live";
      h.sessions = [
        {
          topic,
          pairingTopic,
          expiry: Math.floor(Date.now() / 1000) + 3600,
          namespaces: { hedera: { accounts: ["hedera:mainnet:" + h.account] } },
        },
      ];
      this.signers = [{ topic, getAccountId: () => ({ toString: () => h.account }) }];
      return { topic };
    }
    async disconnectAll() {
      this.signers = [];
      h.sessions = [];
    }
    async signMessage() {
      h.signCalls += 1;
      if (h.signGate) await h.signGate();
      if (h.signDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, h.signDelayMs));
      return { signatureMap: "AQID" };
    }
    async signAndExecuteTransaction() {
      h.executeCalls += 1;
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
  createWalletConnectConnector,
  pruneDeadSessions,
  resetWalletConnectStateForTests,
} from "../src/adapters/wallet-connect.js";
import { isHederaWalletSession } from "../src/adapters/hedera-session.js";
import { signTestBinding } from "./wallet-sign-fixture.js";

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
  h.restoreSessionsOnInit = false;
  h.pingCalls = 0;
  h.pingMode = "ignore";
  h.executeCalls = 0;
  h.signCalls = 0;
  h.account = "0.0.1234";
  h.signDelayMs = 0;
  h.signGate = null;
  localStorage.removeItem("gram-wc-logged-out");
  setVisibility("visible");
});

afterEach(() => {
  vi.useRealTimers();
  resetWalletConnectStateForTests();
});

describe("HashPack login when the wallet ignores WalletConnect ping", () => {
  it("connects even when ping is never answered", async () => {
    const session = await createWalletConnectConnector("project").connect();
    expect(session.accountId).toBe("0.0.1234");
    expect(h.deletedSessions).toEqual([]);
  });

  it("pairs and signs the login message when ping is ignored, so login can finish", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    await expect(signTestBinding(session)).resolves.toMatchObject({
      signatureMapB64url: "AQID",
    });
    expect(h.signCalls).toBe(1);
    expect(h.deletedSessions).toEqual([]);
    expect(h.sessions.map((item) => item.topic)).toEqual(["session-live"]);
  });

  it("does not prune a restored session because ping went unanswered", async () => {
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
    const connector = h.instances.at(-1) as {
      signers: unknown[];
      walletConnectClient: unknown;
    };
    const removed = await pruneDeadSessions(connector as never, "0.0.1234");
    expect(removed).toEqual([]);
    expect(h.deletedSessions).toEqual([]);
    expect(h.sessions.map((item) => item.topic)).toEqual(["restored"]);
    if (!isHederaWalletSession(restored!)) throw new Error("expected Hedera session");
    await expect(signTestBinding(restored!)).resolves.toMatchObject({
      signatureMapB64url: "AQID",
    });
  });

  it("keeps an unexpired session after WalletConnect drops the pairing record", async () => {
    h.restoreSessionsOnInit = true;
    h.sessions = [
      {
        topic: "settled",
        pairingTopic: "consumed-pairing",
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } },
      },
    ];
    // A leftover pairing from an earlier attempt is still listed, but the settled
    // session's pairing topic is already gone. That is not proof the session died.
    h.pairings = [{ topic: "leftover-pairing", expiry: Math.floor(Date.now() / 1000) + 300, active: false }];
    const restored = await createWalletConnectConnector("project").restore();
    const connector = h.instances.at(-1);
    const removed = await pruneDeadSessions(connector as never, "0.0.1234");
    expect(removed).toEqual([]);
    expect(h.sessions.map((item) => item.topic)).toEqual(["settled"]);
    if (!isHederaWalletSession(restored!)) throw new Error("expected Hedera session");
    await expect(signTestBinding(restored!)).resolves.toMatchObject({
      signatureMapB64url: "AQID",
    });
  });

  it("still delivers a login signature that arrives after returning from HashPack", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    let release: (() => void) | undefined;
    h.signGate = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = signTestBinding(session);
    await vi.waitFor(() => expect(h.signCalls).toBe(1));
    setVisibility("hidden");
    setVisibility("visible");
    window.dispatchEvent(new Event("focus"));
    release!();
    await expect(pending).resolves.toMatchObject({ signatureMapB64url: "AQID" });
  });

  it("sends a payment when ping is ignored, without requiring a ping ack", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    h.pingCalls = 0;
    await expect(session.executeTransaction(new Uint8Array([1, 2, 3]))).resolves.toEqual({
      transactionId: "0.0.1234@1.2",
    });
    expect(h.executeCalls).toBe(1);
    expect(h.pingCalls).toBe(0);
    expect(h.deletedSessions).toEqual([]);
  });

  it("lets a ping-ignoring HashPack session send a payment that confirms on the mirror", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { encodeBase64Url } = await import("@gram/protocol");
    const { memoryKeyStore } = await import("@gram/crypto");
    const { createChatService } = await import("../src/lib/chat-service.js");
    const { createMemorySession } = await import("../src/adapters/hedera-session.js");
    const { apiChatOptions, createFakeV1 } = await import("./fake-v1.js");
    const { listOpenPendingPayments } = await import("../src/lib/payment-pending.js");

    const payer = PrivateKey.generateED25519();
    const peer = PrivateKey.generateED25519();
    const connector = createWalletConnectConnector("project");
    const paired = await connector.connect();
    if (!isHederaWalletSession(paired)) throw new Error("expected Hedera session");
    const session = {
      ...paired,
      async signMessage(text: string) {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(payer.sign(prefix)) };
      },
      executeTransaction: paired.executeTransaction.bind(paired),
    };

    let frozenId = "";
    const mirror = {
      async getAccount(accountId: string) {
        return {
          accountId,
          tinybars: 500_000_000n,
          hbar: "5",
          keyType: "ED25519" as const,
          keyHex: accountId === "0.0.1234" ? payer.publicKey.toStringRaw() : peer.publicKey.toStringRaw(),
        };
      },
      async getMessages() {
        return [];
      },
      async listRecentCryptoTransfers() {
        return [];
      },
      async getTransaction(transactionId: string) {
        if (!frozenId) {
          const { Transaction } = await import("@hiero-ledger/sdk");
          void Transaction;
        }
        const normalized = transactionId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
        const expected = frozenId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
        if (!frozenId || normalized !== expected) return null;
        return {
          transactionId: expected,
          entityId: null,
          consensusTimestamp: `${Math.floor(Date.now() / 1000) + 5}.000000001`,
          result: "SUCCESS",
          transfers: [
            { account: "0.0.1234", tinybars: -100_000_000n },
            { account: "0.0.200", tinybars: 100_000_000n },
          ],
        };
      },
    };

    const stores = () => {
      const map = new Map<string, ReturnType<typeof memoryKeyStore>>();
      return (name: string) => {
        const existing = map.get(name);
        if (existing) return existing;
        const created = memoryKeyStore();
        map.set(name, created);
        return created;
      };
    };
    const fake = createFakeV1();
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    const peerChat = createChatService(mirror, "0.0.77", stores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(session, { explicitDeviceLink: true });
    await peerChat.ensureReady(
      createMemorySession({
        accountId: "0.0.200",
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(peer.sign(prefix)) };
        },
      }),
      { explicitDeviceLink: true },
    );
    await chat.openPeer("0.0.200");
    const originalExecute = session.executeTransaction;
    session.executeTransaction = async (bytes, options) => {
      const { Transaction } = await import("@hiero-ledger/sdk");
      frozenId = Transaction.fromBytes(new Uint8Array(bytes)).transactionId?.toString() ?? "";
      return originalExecute(bytes, options);
    };
    const sent = await chat.sendHbar("0.0.200", 100_000_000n);
    expect(h.executeCalls).toBe(1);
    expect(h.pingCalls).toBe(0);
    expect(sent.status).toBe("confirmed");
    expect(listOpenPendingPayments("0.0.1234")).toHaveLength(0);
  }, 20_000);
});
