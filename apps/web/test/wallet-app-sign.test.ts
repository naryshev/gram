import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HISTORY_BACKUP_HEADER,
  appManageRequestHash,
  buildAppAdminText,
  buildAppKeysRevokeAllText,
  buildAppManageText,
  buildAppRegistrationText,
  buildBindingText,
  buildBusinessDeviceRegistrationText,
  buildBusinessDevicesRevokeAllText,
  buildRevocationText,
  buildWalletSigninMessage,
  businessDevicesHash,
  deriveDeviceId,
} from "@gram/protocol";
import { isHederaWalletSession } from "../src/adapters/hedera-session.js";
import {
  SIGN_REQUIRES_USER_GESTURE_MESSAGE,
  createWalletConnectConnector,
  createWalletGesture,
  resetWalletConnectStateForTests,
  signAppAdmin,
  signAppKeysRevokeAll,
  signAppManage,
  signAppRegistration,
  signBusinessDeviceRegistration,
  signBusinessDevicesRevokeAll,
  signHistoryBackupMessage,
  signLoginMessage,
  signManageDevices,
} from "../src/adapters/wallet-connect.js";

const h = vi.hoisted(() => {
  const state = {
    instances: [] as unknown[],
    sessions: [] as Array<{ topic: string; expiry?: number; namespaces?: { hedera?: { accounts?: string[] } } }>,
    signCalls: [] as Array<{ signerAccountId: string; message: string }>,
    account: "0.0.1234",
    openModalCalls: 0,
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
      this.walletConnectClient = {
        ping: async () => undefined,
        core: {
          pairing: { getPairings: () => [], disconnect: async () => undefined },
          relay: { connected: true, connect: async () => undefined },
        },
        session: { getAll: () => h.sessions, delete: async () => undefined },
      };
    }
    async openModal() {
      h.openModalCalls += 1;
      const topic = "session-" + h.openModalCalls;
      this.signers = [{ topic, getAccountId: () => ({ toString: () => "hedera:mainnet:" + h.account }) }];
      h.sessions = [{
        topic,
        expiry: Math.floor(Date.now() / 1000) + 3600,
        namespaces: { hedera: { accounts: ["hedera:mainnet:" + h.account] } },
      }];
    }
    async signMessage(params: { signerAccountId: string; message: string }) {
      h.signCalls.push(params);
      if (h.signGate) await h.signGate();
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
const APP_ID = "dapp_" + "ab".repeat(16);
const NONCE = "cd".repeat(16);
const EXPIRES_MS = "2027-01-02T00:05:00.000Z";
const SERVER = "app.usegram.app";

function registrationText(account = "0.0.1234") {
  return buildAppRegistrationText({
    server: SERVER,
    appId: APP_ID,
    account,
    name: "Example App",
    domains: ["app.example.com"],
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function adminText() {
  return buildAppAdminText({
    server: SERVER,
    action: "approve",
    appId: APP_ID,
    revision: 1,
    capabilities: ["notify"],
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function manageText() {
  return buildAppManageText({
    server: SERVER,
    appId: APP_ID,
    action: "issue_key",
    revision: 2,
    requestHash: appManageRequestHash({ action: "issue_key", scopes: ["notify:send"] }),
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function keysRevokeText(account = "0.0.1234") {
  return buildAppKeysRevokeAllText({
    server: SERVER,
    appId: APP_ID,
    ownerAccount: account,
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function businessRegistrationText(account = "0.0.1234") {
  return buildBusinessDeviceRegistrationText({
    server: SERVER,
    appId: APP_ID,
    account,
    deviceId: DEVICE_ID,
    deviceSigningKeyHex: KEY_HEX,
    inboxTopic: "0.0.10",
    dirTopic: "0.0.11",
    revokeDeviceId: null,
    revokeDeviceSigningKeyHex: null,
    nonce: NONCE,
    expiresAt: "2027-01-02T00:05:00Z",
    bindingExpiresAt: "2027-06-01T00:00:00Z",
  });
}

function businessRevokeText(account = "0.0.1234") {
  return buildBusinessDevicesRevokeAllText({
    server: SERVER,
    appId: APP_ID,
    ownerAccount: account,
    devicesHash: businessDevicesHash([{ deviceId: DEVICE_ID, deviceSigningKeyHex: KEY_HEX }]),
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function loginMessage() {
  return buildWalletSigninMessage({
    domain: SERVER,
    network: "mainnet",
    account: "0.0.1234",
    deviceId: DEVICE_ID,
    deviceSigningKeyHex: KEY_HEX,
    inboxTopic: "0.0.10",
    dirTopic: "0.0.11",
    revokeDeviceId: null,
    revokeDeviceSigningKeyHex: null,
    issuedAt: "2027-01-02T00:00:00Z",
    authExpiresAt: "2027-01-02T00:05:00Z",
    expiresAt: "2027-06-01T00:00:00Z",
    nonce: "ef".repeat(16),
  });
}

function setActivation(value: { isActive: boolean } | undefined) {
  Object.defineProperty(navigator, "userActivation", { configurable: true, value });
}

beforeEach(() => {
  resetWalletConnectStateForTests();
  h.instances = [];
  h.sessions = [];
  h.signCalls = [];
  h.account = "0.0.1234";
  h.openModalCalls = 0;
  h.signGate = null;
  sessionStorage.clear();
  localStorage.clear();
  setActivation({ isActive: true });
});

afterEach(() => {
  resetWalletConnectStateForTests();
});

describe("app typed signers", () => {
  it("signs each canonical app and business text with an exact mainnet signer", async () => {
    await createWalletConnectConnector("project").connect();
    const cases: Array<[string, () => Promise<unknown>]> = [
      [adminText(), () => signAppAdmin("0.0.1234", adminText(), { gesture: createWalletGesture("0.0.1234", "app-admin") })],
      [registrationText(), () => signAppRegistration("0.0.1234", registrationText(), { gesture: createWalletGesture("0.0.1234", "app-registration") })],
      [manageText(), () => signAppManage("0.0.1234", manageText(), { gesture: createWalletGesture("0.0.1234", "app-manage") })],
      [keysRevokeText(), () => signAppKeysRevokeAll("0.0.1234", keysRevokeText(), { gesture: createWalletGesture("0.0.1234", "app-keys-revoke-all") })],
      [businessRegistrationText(), () => signBusinessDeviceRegistration("0.0.1234", businessRegistrationText(), { gesture: createWalletGesture("0.0.1234", "business-device-registration") })],
      [businessRevokeText(), () => signBusinessDevicesRevokeAll("0.0.1234", businessRevokeText(), { gesture: createWalletGesture("0.0.1234", "business-devices-revoke-all") })],
    ];
    for (const [text, sign] of cases) {
      await sign();
      expect(h.signCalls.at(-1)).toEqual({ signerAccountId: "hedera:mainnet:0.0.1234", message: text });
    }
  });

  it("rejects non-canonical texts, account mismatches, and a manage hash mismatch", async () => {
    await createWalletConnectConnector("project").connect();
    const before = h.signCalls.length;
    await expect(signAppAdmin("0.0.1234", adminText().replace("[", "[ "), { gesture: createWalletGesture("0.0.1234", "app-admin") })).rejects.toThrow(/admin|canonical/i);
    await expect(signAppRegistration("0.0.1234", registrationText() + "\n", { gesture: createWalletGesture("0.0.1234", "app-registration") })).rejects.toThrow(/registration|canonical/i);
    await expect(signAppRegistration("0.0.9999", registrationText(), { gesture: createWalletGesture("0.0.9999", "app-registration") })).rejects.toThrow(/account/i);
    await expect(signAppKeysRevokeAll("0.0.9999", keysRevokeText(), { gesture: createWalletGesture("0.0.9999", "app-keys-revoke-all") })).rejects.toThrow(/account/i);
    await expect(signAppManage("0.0.1234", manageText(), {
      gesture: createWalletGesture("0.0.1234", "app-manage"),
      mutation: { action: "issue_key", scopes: ["usage:read"] },
    })).rejects.toThrow(/requestHash|mutation/i);
    await expect(signBusinessDeviceRegistration("0.0.9999", businessRegistrationText(), { gesture: createWalletGesture("0.0.9999", "business-device-registration") })).rejects.toThrow(/account/i);
    expect(h.signCalls).toHaveLength(before);
    await signAppManage("0.0.1234", manageText(), {
      gesture: createWalletGesture("0.0.1234", "app-manage"),
      mutation: { action: "issue_key", scopes: ["notify:send", "notify:send"] },
    });
    expect(h.signCalls.at(-1)?.message).toBe(manageText());
  });

  it("requires a matching single-use gesture and honors AbortSignal", async () => {
    await createWalletConnectConnector("project").connect();
    await expect(signAppAdmin("0.0.1234", adminText(), { gesture: { createdAt: Date.now() } })).rejects.toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
    const gesture = createWalletGesture("0.0.1234", "app-admin");
    await signAppAdmin("0.0.1234", adminText(), { gesture });
    await expect(signAppAdmin("0.0.1234", adminText(), { gesture })).rejects.toThrow(SIGN_REQUIRES_USER_GESTURE_MESSAGE);

    h.signGate = () => new Promise(() => undefined);
    const abort = new AbortController();
    const pending = signAppManage("0.0.1234", manageText(), {
      gesture: createWalletGesture("0.0.1234", "app-manage"),
      signal: abort.signal,
    });
    await vi.waitFor(() => expect(h.signCalls.length).toBeGreaterThan(1));
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    h.signGate = null;
  });
});

describe("app cross-domain rejection", () => {
  it("refuses login, binding, revocation, and backup text on every app signer", async () => {
    await createWalletConnectConnector("project").connect();
    const foreign = [
      loginMessage(),
      buildBindingText({
        network: "mainnet",
        account: "0.0.1234",
        deviceId: DEVICE_ID,
        deviceSigningKeyHex: KEY_HEX,
        inboxTopic: "0.0.10",
        dirTopic: "0.0.11",
        issuedAt: "2027-01-02T00:00:00Z",
        expiresAt: "2027-06-01T00:00:00Z",
        nonce: "11".repeat(16),
      }),
      buildRevocationText({
        network: "mainnet",
        account: "0.0.1234",
        deviceId: DEVICE_ID,
        deviceSigningKeyHex: KEY_HEX,
        dirTopic: "0.0.11",
        issuedAt: "2027-01-02T00:00:00Z",
        nonce: "22".repeat(16),
      }),
      HISTORY_BACKUP_HEADER + "\naccount: 0.0.1234\nnetwork: hedera:mainnet",
    ];
    const signers = [
      (text: string) => signAppAdmin("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "app-admin") }),
      (text: string) => signAppRegistration("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "app-registration") }),
      (text: string) => signAppManage("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "app-manage") }),
      (text: string) => signAppKeysRevokeAll("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "app-keys-revoke-all") }),
      (text: string) => signBusinessDeviceRegistration("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "business-device-registration") }),
      (text: string) => signBusinessDevicesRevokeAll("0.0.1234", text, { gesture: createWalletGesture("0.0.1234", "business-devices-revoke-all") }),
    ];
    for (const text of foreign) {
      const before = h.signCalls.length;
      for (const sign of signers) await expect(sign(text)).rejects.toThrow(/canonical|admin|registration|manage|revoke|business/i);
      expect(h.signCalls).toHaveLength(before);
    }
  });

  it("refuses app text on login, manage-devices, and history-backup signers", async () => {
    await createWalletConnectConnector("project").connect();
    for (const text of [adminText(), registrationText(), manageText(), keysRevokeText(), businessRegistrationText(), businessRevokeText()]) {
      const before = h.signCalls.length;
      await expect(signLoginMessage("0.0.1234", text)).rejects.toThrow(/sign-in|canonical/i);
      await expect(signManageDevices("0.0.1234", text)).rejects.toThrow(/manage|canonical/i);
      await expect(signHistoryBackupMessage("0.0.1234", createWalletGesture("0.0.1234", "history-backup"), text)).rejects.toThrow(/history-backup|ASCII|printable/i);
      expect(h.signCalls).toHaveLength(before);
    }
  });
});

describe("app parser and header checks stay wired", () => {
  it("keeps each parser and header check in the wallet adapter", () => {
    const source = readFileSync(join(process.cwd(), "src/adapters/wallet-connect.ts"), "utf8");
    expect(source).toMatch(/parseAppAdminText\(text\)/);
    expect(source).toMatch(/parseAppRegistrationText\(text\)/);
    expect(source).toMatch(/parseAppManageText\(text\)/);
    expect(source).toMatch(/parseAppKeysRevokeAllText\(text\)/);
    expect(source).toMatch(/parseBusinessDeviceRegistrationText\(text\)/);
    expect(source).toMatch(/parseBusinessDevicesRevokeAllText\(text\)/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== APP_ADMIN_HEADER/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== APP_REGISTRATION_HEADER/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== APP_MANAGE_HEADER/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== APP_KEYS_REVOKE_ALL_HEADER/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== BUSINESS_DEVICE_REGISTRATION_HEADER/);
    expect(source).toMatch(/walletSignHeaderOf\(text\) !== BUSINESS_DEVICES_REVOKE_ALL_HEADER/);
    expect(source).toMatch(/isAppWalletSignText\(messageString\) \|\| walletSignHeaderOf\(messageString\) !== "gram: sign in and link device"/);
    expect(source).toContain('if (isAppWalletSignText(messageString)) {\n    throw new Error("Device management requires a canonical challenge message.");');
    expect(source).toMatch(/if \(isAppWalletSignText\(text\)\) throw new HistoryBackupSignError\(\);/);
    expect(source).not.toMatch(/signNotify/);
  });
});

void isHederaWalletSession;
