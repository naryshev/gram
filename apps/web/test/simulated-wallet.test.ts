import { beforeEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { createChatService } from "../src/lib/chat-service.js";
import { createBrowserFakeLedger, resetBrowserFakeLedgerForTests } from "../src/lib/simulated-ledger.js";
import {
  SIMULATED_PRESET_ACCOUNTS,
  SIMULATED_WALLET_NAME,
  createSimulatedWalletConnector,
  isSimulatedSession,
} from "../src/adapters/simulated-wallet.js";
import { verifyWalletSignature } from "../src/lib/wallet-verify.js";
import { useSession } from "../src/state/session.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

describe("simulated local wallet", () => {
  beforeEach(() => {
    resetBrowserFakeLedgerForTests();
    localStorage.clear();
    useSession.getState().reset();
  });

  it("connects a native 0.0.x account and signs a real Hedera-prefixed KEY_BINDING payload", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    const connector = createSimulatedWalletConnector(ledger);
    const session = await connector.connectAccount("0.0.1001");
    expect(session.accountId).toBe("0.0.1001");
    expect(session.network).toBe("mainnet");
    expect(session.walletName).toBe(SIMULATED_WALLET_NAME);
    expect(isSimulatedSession(session)).toBe(true);

    const text = "gram: link device";
    const signed = await session.signMessage(text);
    const account = await ledger.mirror.getAccount("0.0.1001");
    expect(account?.keyType).toBe("ED25519");
    await expect(
      verifyWalletSignature({
        text,
        signatureMapB64url: signed.signatureMapB64url,
        key: { type: "ED25519", keyHex: account!.keyHex! },
      }),
    ).resolves.toBe(true);
  });

  it("rejects 0x EVM addresses with the same native-account validation", async () => {
    const ledger = createBrowserFakeLedger();
    const connector = createSimulatedWalletConnector(ledger);
    await expect(connector.connectAccount("0x52908400098527886E0F7030069857D2E4169EE7")).rejects.toThrow(
      EVM_ACCOUNT_MESSAGE,
    );
  });

  it("exposes one-click presets for two-account testing", () => {
    expect(SIMULATED_PRESET_ACCOUNTS).toEqual(["0.0.1001", "0.0.1002", "0.0.1003"]);
  });

  it("restores the same simulated account key after reload", async () => {
    await import("../src/polyfills.js");
    const firstLedger = createBrowserFakeLedger();
    const first = await createSimulatedWalletConnector(firstLedger).connectAccount("0.0.1002");
    const firstAccount = await firstLedger.mirror.getAccount("0.0.1002");
    const signed = await first.signMessage("reload-check");

    resetBrowserFakeLedgerForTests({ keepStorage: true });
    const secondLedger = createBrowserFakeLedger();
    sessionStorage.setItem("gram-sim-session", "0.0.1002");
    const restored = await createSimulatedWalletConnector(secondLedger).restore();
    expect(restored?.accountId).toBe("0.0.1002");
    const secondAccount = await secondLedger.mirror.getAccount("0.0.1002");
    expect(secondAccount?.keyHex).toBe(firstAccount?.keyHex);
    await expect(
      verifyWalletSignature({
        text: "reload-check",
        signatureMapB64url: signed.signatureMapB64url,
        key: { type: "ED25519", keyHex: secondAccount!.keyHex! },
      }),
    ).resolves.toBe(true);
  });

  it("does not treat a raw 64-byte signature as a skipped verification path", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const other = PrivateKey.generateED25519();
    const ledger = createBrowserFakeLedger();
    const session = await createSimulatedWalletConnector(ledger).connectAccount("0.0.1001");
    const signed = await session.signMessage("bound");
    await expect(
      verifyWalletSignature({
        text: "bound",
        signatureMapB64url: signed.signatureMapB64url,
        key: { type: "ED25519", keyHex: other.publicKey.toStringRaw() },
      }),
    ).resolves.toBe(false);
    expect(encodeBase64Url(new Uint8Array(64))).not.toBe(signed.signatureMapB64url);
  });
});

describe("simulated ChatService MLS", () => {
  beforeEach(() => {
    resetBrowserFakeLedgerForTests();
    localStorage.clear();
  });

  it("exchanges a real MLS DM between two simulated accounts through ChatService", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const connector = createSimulatedWalletConnector(ledger);
    const alice = await connector.connectAccount("0.0.1001");
    const bob = await connector.connectAccount("0.0.1002");
    const directory = ledger.directoryTopic();
    expect(directory).toMatch(/^0\.0\.\d+$/);

    const aliceChat = createChatService(ledger.mirror, directory, sharedStores());
    const bobChat = createChatService(ledger.mirror, directory, sharedStores());
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);

    const opened = await aliceChat.openPeer("0.0.1002");
    expect(opened.topicId).toBeTruthy();
    await bobChat.pollInbox();
    await aliceChat.sendText("0.0.1002", "hello from simulated alice");
    const bobBubbles = await bobChat.loadThread("0.0.1001");
    expect(bobBubbles.some((bubble) => bubble.text === "hello from simulated alice")).toBe(true);
    await bobChat.sendText("0.0.1001", "hello back from bob");
    const aliceBubbles = await aliceChat.loadThread("0.0.1002");
    expect(aliceBubbles.some((bubble) => bubble.text === "hello back from bob")).toBe(true);
  });

  it("creates a group and delivers an MLS group message between simulated accounts", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const connector = createSimulatedWalletConnector(ledger);
    const alice = await connector.connectAccount("0.0.1001");
    const bob = await connector.connectAccount("0.0.1002");
    const carol = await connector.connectAccount("0.0.1003");
    const directory = ledger.directoryTopic();
    const aliceChat = createChatService(ledger.mirror, directory, sharedStores());
    const bobChat = createChatService(ledger.mirror, directory, sharedStores());
    const carolChat = createChatService(ledger.mirror, directory, sharedStores());
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    await carolChat.ensureReady(carol);

    const group = await aliceChat.createGroup("Sim crew", ["0.0.1002", "0.0.1003"]);
    expect(group.members).toEqual(["0.0.1001", "0.0.1002", "0.0.1003"]);
    await bobChat.pollInbox();
    await carolChat.pollInbox();
    const bobGroup = bobChat.listGroups()[0];
    expect(bobGroup).toBeTruthy();
    await aliceChat.sendGroupText(group.id, "hello simulated group");
    const bobBubbles = await bobChat.loadGroupThread(bobGroup!.id);
    expect(bobBubbles.some((bubble) => bubble.text === "hello simulated group")).toBe(true);
  });

  it("revokes a simulated device through a real KEY_REVOKE envelope", async () => {
    await import("../src/polyfills.js");
    const ledger = createBrowserFakeLedger();
    await ledger.ensureReady();
    const session = await createSimulatedWalletConnector(ledger).connectAccount("0.0.1001");
    const chat = createChatService(ledger.mirror, ledger.directoryTopic(), sharedStores());
    await chat.ensureReady(session);
    const devices = await chat.listDevices();
    expect(devices).toHaveLength(1);
    await chat.revokeDevice(devices[0]!.deviceId);
    const after = await chat.listDevices();
    expect(after.some((device) => device.deviceId === devices[0]!.deviceId)).toBe(false);
  });
});
