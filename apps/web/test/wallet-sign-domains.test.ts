import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HISTORY_BACKUP_HEADER,
  buildBindingText,
  buildDeviceResetText,
  buildManageDevicesListText,
  buildRevocationText,
  buildWalletSigninMessage,
  deriveDeviceId,
} from "@gram/protocol";
import { isHederaWalletSession } from "../src/adapters/hedera-session.js";
import {
  SIGN_REQUIRES_USER_GESTURE_MESSAGE,
  WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE,
  cleanupStalePairings,
  createWalletConnectConnector,
  createWalletGesture,
  resetWalletConnectStateForTests,
  signBinding,
  signDeviceReset,
  signHistoryBackupMessage,
  signLoginMessage,
  signManageDevices,
  signRevocation,
} from "../src/adapters/wallet-connect.js";

const h = vi.hoisted(() => {
  const state = {
    instances: [] as unknown[],
    pairings: [] as { topic: string; expiry: number; active: boolean }[],
    sessions: [] as Array<{
      topic: string;
      expiry?: number;
      namespaces?: { hedera?: { accounts?: string[] } };
    }>,
    deletedSessions: [] as string[],
    disconnectedPairings: [] as string[],
    signCalls: [] as Array<{ signerAccountId: string; message: string }>,
    account: "0.0.1234",
    openModalCalls: 0,
    restoreSessionsOnInit: false,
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
          getAccountId: () => ({
            toString: () => session.namespaces?.hedera?.accounts?.[0] ?? "hedera:mainnet:" + h.account,
          }),
        }));
      }
      this.walletConnectClient = {
        ping: async () => undefined,
        core: {
          pairing: {
            getPairings: () => h.pairings,
            disconnect: async ({ topic }: { topic: string }) => {
              h.disconnectedPairings.push(topic);
              h.pairings = h.pairings.filter((pairing) => pairing.topic !== topic);
            },
          },
          relay: { connected: true, connect: async () => undefined },
        },
        session: {
          getAll: () => h.sessions,
          delete: async (topic: string) => {
            h.deletedSessions.push(topic);
            h.sessions = h.sessions.filter((session) => session.topic !== topic);
          },
        },
      };
    }
    async openModal() {
      h.openModalCalls += 1;
      const topic = "session-" + h.openModalCalls;
      this.signers = [
        {
          topic,
          getAccountId: () => ({ toString: () => h.account }),
        },
      ];
      h.sessions = [
        {
          topic,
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

const KEY_HEX = "11".repeat(32);
const DEVICE_ID = deriveDeviceId(Uint8Array.from(KEY_HEX.match(/../g)!.map((byte) => Number.parseInt(byte, 16))));

function bindingInput(account = "0.0.1234") {
  return {
    network: "mainnet" as const,
    account,
    deviceId: DEVICE_ID,
    deviceSigningKeyHex: KEY_HEX,
    inboxTopic: "0.0.10",
    dirTopic: "0.0.11",
    issuedAt: "2027-01-02T00:00:00Z",
    expiresAt: "2027-06-01T00:00:00Z",
    nonce: "ab".repeat(16),
  };
}

function loginMessage(account = "0.0.1234") {
  return buildWalletSigninMessage({
    domain: "app.usegram.app",
    network: "mainnet",
    account,
    deviceId: DEVICE_ID,
    deviceSigningKeyHex: KEY_HEX,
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

function setActivation(value: { isActive: boolean } | undefined) {
  Object.defineProperty(navigator, "userActivation", { configurable: true, value });
}

beforeEach(() => {
  resetWalletConnectStateForTests();
  h.instances = [];
  h.pairings = [];
  h.sessions = [];
  h.deletedSessions = [];
  h.disconnectedPairings = [];
  h.signCalls = [];
  h.account = "0.0.1234";
  h.openModalCalls = 0;
  h.restoreSessionsOnInit = false;
  sessionStorage.clear();
  localStorage.clear();
  setActivation({ isActive: true });
});

afterEach(() => {
  vi.useRealTimers();
  resetWalletConnectStateForTests();
});

describe("typed wallet signers", () => {
  it("does not let session.signMessage pass caller text to the wallet", async () => {
    const session = await createWalletConnectConnector("project").connect();
    if (!isHederaWalletSession(session)) throw new Error("expected Hedera session");
    await expect(session.signMessage(HISTORY_BACKUP_HEADER + "\naccount: 0.0.1234")).rejects.toThrow(/typed/i);
    await expect(session.signMessage("gram: link device\nv: 1")).rejects.toThrow(/typed/i);
    expect(h.signCalls).toEqual([]);
  });

  it("builds binding and revocation text itself and rejects a mutated login challenge", async () => {
    await createWalletConnectConnector("project").connect();
    const binding = bindingInput();
    await signBinding("0.0.1234", binding);
    expect(h.signCalls.at(-1)?.message).toBe(buildBindingText(binding));

    const revocation = {
      network: "mainnet" as const,
      account: "0.0.1234",
      deviceId: DEVICE_ID,
      deviceSigningKeyHex: KEY_HEX,
      dirTopic: "0.0.11",
      issuedAt: "2027-01-02T00:00:00Z",
      nonce: "ef".repeat(16),
    };
    await signRevocation("0.0.1234", revocation);
    expect(h.signCalls.at(-1)?.message).toBe(buildRevocationText(revocation));

    const login = loginMessage();
    await signLoginMessage("0.0.1234", login);
    expect(h.signCalls.at(-1)?.message).toBe(login);

    const before = h.signCalls.length;
    await expect(signLoginMessage("0.0.1234", login.replace("v: 2", "v: 3"))).rejects.toThrow(/sign-in|login|canonical/i);
    await expect(signLoginMessage("0.0.1234", "gram: link device\nv: 1")).rejects.toThrow(/sign-in|login|canonical/i);
    await expect(signLoginMessage("0.0.9999", login)).rejects.toThrow(/account/i);
    expect(h.signCalls).toHaveLength(before);
  });

  it("signs only canonical manage-devices and reset texts", async () => {
    await createWalletConnectConnector("project").connect();
    const list = buildManageDevicesListText({
      account: "0.0.1234",
      nonce: "12".repeat(16),
      expiresAt: "2027-01-02T00:05:00Z",
    });
    await signManageDevices("0.0.1234", list);
    expect(h.signCalls.at(-1)?.message).toBe(list);

    const reset = {
      account: "0.0.1234",
      previousDevice: { kind: "unspecified" as const },
      issuedAt: "2027-01-02T00:00:00Z",
      nonce: "34".repeat(16),
    };
    await signDeviceReset("0.0.1234", reset);
    expect(h.signCalls.at(-1)?.message).toBe(buildDeviceResetText(reset));

    const before = h.signCalls.length;
    await expect(signManageDevices("0.0.1234", list + "\nextra")).rejects.toThrow(/manage|canonical/i);
    await expect(
      signDeviceReset("0.0.1234", { ...reset, account: "0.0.9999" }),
    ).rejects.toThrow(/account/i);
    expect(h.signCalls).toHaveLength(before);
  });
});

describe("history-backup gesture and text", () => {
  const backup = HISTORY_BACKUP_HEADER + "\naccount: 0.0.1234\nnetwork: hedera:mainnet";

  it("refuses to mint a gesture without an active user activation", () => {
    setActivation(undefined);
    expect(() => createWalletGesture("0.0.1234", "history-backup")).toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
    setActivation({ isActive: false });
    expect(() => createWalletGesture("0.0.1234", "history-backup")).toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
  });

  it("rejects expired, wrong-account, and wrong-purpose gestures", async () => {
    await createWalletConnectConnector("project").connect();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
    const expired = createWalletGesture("0.0.1234", "history-backup");
    vi.setSystemTime(new Date("2027-01-02T00:00:06Z"));
    await expect(signHistoryBackupMessage("0.0.1234", expired, backup)).rejects.toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);

    vi.useRealTimers();
    const wrongAccount = createWalletGesture("0.0.1234", "history-backup");
    await expect(signHistoryBackupMessage("0.0.9999", wrongAccount, backup)).rejects.toThrow(
      SIGN_REQUIRES_USER_GESTURE_MESSAGE,
    );
    const wrongPurpose = createWalletGesture("0.0.1234", "binding");
    await expect(signHistoryBackupMessage("0.0.1234", wrongPurpose, backup)).rejects.toThrow(
      SIGN_REQUIRES_USER_GESTURE_MESSAGE,
    );
    expect(h.signCalls).toEqual([]);
  });

  it("rejects backup text with controls or more than 4096 bytes before a wallet request", async () => {
    await createWalletConnectConnector("project").connect();
    const rejected = [
      backup + "\0",
      backup + "\r",
      backup + "\t",
      HISTORY_BACKUP_HEADER + "\n" + "a".repeat(4096),
    ];
    for (const text of rejected) {
      const gesture = createWalletGesture("0.0.1234", "history-backup");
      await expect(signHistoryBackupMessage("0.0.1234", gesture, text)).rejects.toThrow(/history-backup|ASCII|printable/i);
    }
    expect(h.signCalls).toEqual([]);
    const gesture = createWalletGesture("0.0.1234", "history-backup");
    await expect(signHistoryBackupMessage("0.0.1234", gesture, backup)).resolves.toBeInstanceOf(Uint8Array);
  });
});

describe("pending pairing age and forced reconnect", () => {
  it("prunes a pending pairing after the max age", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    sessionStorage.setItem("gram-wc-pairing-seen:pending-no-expiry", String(now - 6 * 60_000));
    sessionStorage.setItem("gram-wc-pending-pairing", "pending-no-expiry");
    h.pairings = [{ topic: "pending-no-expiry", expiry: 0, active: false }];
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
    await cleanupStalePairings(connector as never);
    expect(h.disconnectedPairings).toEqual(["pending-no-expiry"]);
    expect(sessionStorage.getItem("gram-wc-pending-pairing")).toBeNull();
  });

  it("forces a fresh pairing for the target account even if its signer is still present", async () => {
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
    const instance = h.instances.at(-1) as {
      signers: Array<{ topic?: string; getAccountId(): { toString(): string } }>;
      walletConnectClient: { session: { delete: (topic: string) => Promise<void> } };
    };
    const held = instance.signers;
    Object.defineProperty(instance, "signers", {
      configurable: true,
      get: () => held,
      set: () => undefined,
    });
    instance.walletConnectClient.session.delete = async () => undefined;
    const modal = instance as unknown as { openModal: () => Promise<unknown> };
    const openModal = modal.openModal.bind(instance);
    modal.openModal = async () => {
      const sessions = h.sessions;
      await openModal();
      h.sessions = [...sessions, ...h.sessions];
    };
    const next = await connector.reconnect!("0.0.1234");
    expect(next.accountId).toBe("0.0.1234");
    expect(h.openModalCalls).toBe(1);
  });
});

void WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE;
