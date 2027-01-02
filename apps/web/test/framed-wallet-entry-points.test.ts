import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectAdditionalWallet,
  createWalletConnectConnector,
  prepareAdditionalWalletPairing,
  prepareConnectPairing,
  reconnect,
  resetWalletConnectStateForTests,
  restore,
} from "../src/adapters/wallet-connect.js";

type Session = { topic: string; namespaces: { hedera: { accounts: string[] } } };
type Signer = { topic: string; getAccountId(): { toString(): string } };

const h = vi.hoisted(() => ({
  loaded: vi.fn(),
  constructed: vi.fn(),
  init: vi.fn(),
  openModal: vi.fn(),
  deleteSession: vi.fn(),
  connectURI: vi.fn(),
  failPairing: false,
  sessions: [] as Session[],
  instance: null as null | { signers: Signer[] },
}));

const sessionKey = "wc@2:client:session::session";

vi.mock("../src/polyfills.js", async (importOriginal) => {
  h.loaded();
  return await importOriginal();
});

vi.mock("@hashgraph/hedera-wallet-connect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hashgraph/hedera-wallet-connect")>();
  class DAppConnector {
    signers: Signer[] = [];
    walletConnectClient: unknown;
    walletConnectModal = { closeModal: () => undefined };
    constructor() {
      h.constructed();
      h.instance = this;
    }
    async init() {
      h.init();
      this.signers = h.sessions.map((session) => ({
        topic: session.topic,
        getAccountId: () => ({
          toString: () => session.namespaces.hedera.accounts[0]!.split(":")[2]!,
        }),
      }));
      this.walletConnectClient = {
        session: {
          getAll: () => h.sessions,
          delete: async (topic: string) => {
            h.deleteSession(topic);
            h.sessions = h.sessions.filter((session) => session.topic !== topic);
            localStorage.removeItem("wc@2:client:session::" + topic);
          },
        },
        ping: async () => undefined,
        extend: async () => undefined,
        on: () => undefined,
        core: {
          pairing: {
            getPairings: () => [],
            disconnect: async () => undefined,
            pairings: { delete: async () => undefined },
          },
          relayer: {
            connected: true,
            transportOpen: async () => undefined,
            restartTransport: async () => undefined,
          },
        },
      };
    }
    async connectURI() {
      h.connectURI();
      if (h.failPairing) throw new Error("pairing unavailable");
      sessionStorage.setItem("wc@2:pairing", "created");
      return {
        uri: "wc:additional-pairing",
        approval: async () => ({
          topic: "additional",
          namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.5678"] } },
        }),
      };
    }
    async onSessionConnected(session: Session) {
      h.sessions.push(session);
      this.signers.push({
        topic: session.topic,
        getAccountId: () => ({ toString: () => "0.0.5678" }),
      });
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

function seedSession() {
  h.sessions = [
    { topic: "session", namespaces: { hedera: { accounts: ["hedera:mainnet:0.0.1234"] } } },
  ];
  localStorage.setItem(sessionKey, JSON.stringify(h.sessions));
}

function storage(store: Storage) {
  return Object.fromEntries(
    Array.from({ length: store.length }, (_, i) => store.key(i)!)
      .sort()
      .map((key) => [key, store.getItem(key)]),
  );
}

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  resetWalletConnectStateForTests();
  vi.clearAllMocks();
  vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
  h.failPairing = false;
  h.instance = null;
  seedSession();
  localStorage.setItem("gram-active-account-v1", "0.0.1234");
  sessionStorage.setItem("gram-wc-pending-pairing", "expired-pairing");
  setFramed(false);
});

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetWalletConnectStateForTests();
});

const connector = () => createWalletConnectConnector("test-project");
const framedError = /cannot connect a wallet while framed/;

type Outcome = "reject" | "null" | "none";
const entries: Array<[string, () => Promise<unknown> | void, Outcome]> = [
  ["connect", () => connector().connect(), "reject"],
  ["reconnect", () => connector().reconnect!("0.0.1234"), "reject"],
  ["reconnect of the active account", () => connector().reconnect!(), "reject"],
  ["reconnect without a known account", () => connector().reconnect!(), "reject"],
  ["standalone reconnect", () => reconnect("0.0.1234"), "reject"],
  ["connectAdditionalWallet", () => connectAdditionalWallet(), "reject"],
  ["restore", () => connector().restore(), "null"],
  ["standalone restore", () => restore(), "null"],
  ["prepareConnectPairing", () => prepareConnectPairing(), "none"],
  ["prepareAdditionalWalletPairing", () => prepareAdditionalWalletPairing(), "none"],
];

describe("framed wallet entry points", () => {
  describe.each([
    { cached: false, session: true },
    { cached: false, session: false },
    { cached: true, session: true },
    { cached: true, session: false },
  ])("cached=$cached, session=$session", ({ cached, session }) => {
    it.each(entries)(
      "%s refuses to use the wallet and leaves stored sessions untouched",
      async (_name, call, outcome) => {
        if (!session) {
          h.sessions = [];
          localStorage.removeItem(sessionKey);
        }
        if (cached) {
          // Load the connector at top level. Failing the initial pairing leaves no prepared pairing.
          h.failPairing = true;
          await restore();
          await flush();
          h.failPairing = false;
          expect(h.init).toHaveBeenCalledTimes(1);
        }

        if (_name === "reconnect without a known account")
          localStorage.removeItem("gram-active-account-v1");
        vi.clearAllMocks();
        const beforeLocal = storage(localStorage);
        const beforeSessionStorage = storage(sessionStorage);
        const beforeSessions = structuredClone(h.sessions);
        const beforeSigners = [...(h.instance?.signers ?? [])];

        setFramed(true);
        if (outcome === "reject") {
          await expect(Promise.resolve().then(call)).rejects.toThrow(framedError);
        } else if (outcome === "null") {
          await expect(Promise.resolve().then(call)).resolves.toBeNull();
        } else {
          expect(await call()).toBeUndefined();
        }
        await flush();

        expect(h.loaded).not.toHaveBeenCalled();
        expect(h.constructed).not.toHaveBeenCalled();
        expect(h.init).not.toHaveBeenCalled();
        expect(h.deleteSession).not.toHaveBeenCalled();
        expect(h.connectURI).not.toHaveBeenCalled();
        expect(h.openModal).not.toHaveBeenCalled();
        expect(storage(localStorage)).toEqual(beforeLocal);
        expect(storage(sessionStorage)).toEqual(beforeSessionStorage);
        expect(h.sessions).toEqual(beforeSessions);
        expect(h.instance?.signers ?? []).toEqual(beforeSigners);
      },
    );
  });

  it("blocks other paths that load WalletConnect, without deleting the stored session", async () => {
    const before = storage(localStorage);
    setFramed(true);
    await expect(connector().disconnect!("0.0.1234")).rejects.toThrow(framedError);
    expect(h.loaded).not.toHaveBeenCalled();
    expect(h.constructed).not.toHaveBeenCalled();
    expect(h.init).not.toHaveBeenCalled();
    expect(storage(localStorage)).toEqual(before);
    expect(h.sessions).toHaveLength(1);
  });

  it("rejects reconnect and additional wallet connections before reading configuration or storage", async () => {
    setFramed(true);
    const reads = vi.spyOn(Storage.prototype, "getItem");
    await expect(connector().reconnect!()).rejects.toThrow(framedError);
    expect(reads).not.toHaveBeenCalled();

    vi.stubEnv("VITE_REOWN_PROJECT_ID", "");
    await expect(connectAdditionalWallet()).rejects.toThrow(framedError);
    await expect(createWalletConnectConnector(null).reconnect!()).rejects.toThrow(framedError);
    expect(h.constructed).not.toHaveBeenCalled();
  });

  it("preserves a previously prepared additional pairing when a framed call is rejected", async () => {
    prepareAdditionalWalletPairing();
    await flush();
    expect(h.connectURI).toHaveBeenCalledTimes(1);

    setFramed(true);
    await expect(connectAdditionalWallet()).rejects.toThrow(framedError);
    expect(h.sessions.map((session) => session.topic)).toEqual(["session"]);

    setFramed(false);
    await expect(connectAdditionalWallet()).resolves.toMatchObject({ accountId: "0.0.5678" });
    expect(h.connectURI).toHaveBeenCalledTimes(1);
  });

  it("allows top-level restore, pairing preparation, additional wallet connection, and reconnect", async () => {
    await expect(restore()).resolves.toMatchObject({ accountId: "0.0.1234" });
    prepareAdditionalWalletPairing();
    await flush();
    await expect(connector().reconnect!("0.0.1234")).resolves.toMatchObject({
      accountId: "0.0.1234",
    });
    expect(h.deleteSession).toHaveBeenCalledWith("session");
    await expect(connectAdditionalWallet()).resolves.toMatchObject({ accountId: "0.0.5678" });

    resetWalletConnectStateForTests();
    h.sessions = [];
    h.connectURI.mockClear();
    prepareConnectPairing();
    await flush();
    expect(h.connectURI).toHaveBeenCalledTimes(1);
  });
});
