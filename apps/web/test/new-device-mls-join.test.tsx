import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { ChatsPage } from "../src/pages/ChatsPage.js";
import { ConversationSidebar } from "../src/components/ConversationSidebar.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { useSession } from "../src/state/session.js";

function storeFactory(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  useSession.getState().reset();
});

async function makeHarness() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const ALICE = "0.0.10857167";
  const BOB = "0.0.9690555";

  const keys: Record<string, string> = {
    [ALICE]: aliceKey.publicKey.toStringRaw(),
    [BOB]: bobKey.publicKey.toStringRaw(),
  };

  const v1 = createFakeV1({ enableConversationsList: true });
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      const keyHex = keys[accountId];
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };

  const makeWallet = (accountId: string, key: typeof aliceKey) =>
    createMemorySession({
      accountId,
      async signMessage(message: string) {
        const sig = key.sign(
          new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`),
        );
        return { signatureMapB64url: encodeBase64Url(sig) };
      },
      async executeTransaction() {
        return { transactionId: `${accountId}@1700000000.000000001` };
      },
    });

  return {
    ALICE,
    BOB,
    v1,
    mirror,
    aliceWallet: makeWallet(ALICE, aliceKey),
    bobWallet: makeWallet(BOB, bobKey),
  };
}

describe("new-device MLS join and undecryptable pre-link history", () => {
  it("adds a newly linked recipient device before encrypting so post-link DM messages decrypt while pre-link messages show the placeholder", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobDevice1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobDevice1.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Pre-link DM messages between Alice and Bob Device 1.
    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "pre-link message 1");
    await aliceChat.sendText(BOB, "pre-link message 2");

    await bobDevice1.pollInbox();
    const bob1Before = await bobDevice1.loadThread(ALICE);
    expect(bob1Before.map((m) => m.text)).toEqual(["pre-link message 1", "pre-link message 2"]);

    // Bob links a brand-new device (Device 2, e.g. iPhone PWA with empty local keystore).
    localStorage.clear();
  sessionStorage.clear();
    const bobDevice2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bobDevice2.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Before Alice sends anything new: Bob Device 2 sees 0 decrypted bubbles and marks undecryptable pre-link history.
    const bob2Pre = await bobDevice2.loadThread(ALICE);
    expect(bob2Pre).toEqual([]);
    expect(bobDevice2.hasUndecryptableMessages?.(ALICE)).toBe(true);

    // Alice sends a message AFTER Bob Device 2 linked (without calling openPeer again).
    const sentAfter = await aliceChat.sendText(BOB, "post-link message at 3:33 PM");
    expect(sentAfter?.text).toBe("post-link message at 3:33 PM");

    // Bob Device 2 polls inbox, receives the Welcome, and decrypts the post-link message.
    await bobDevice2.pollInbox();
    const bob2After = await bobDevice2.loadThread(ALICE);
    expect(bob2After.map((m) => m.text)).toEqual(["post-link message at 3:33 PM"]);
    // Pre-link messages remain unreadable (D7) and the placeholder flag remains set.
    expect(bob2After.some((m) => m.text === "pre-link message 1")).toBe(false);
    expect(bobDevice2.hasUndecryptableMessages?.(ALICE)).toBe(true);

    // Bob Device 1 (existing device) still decrypts the post-link message cleanly too.
    const bob1After = await bobDevice1.loadThread(ALICE);
    expect(bob1After.some((m) => m.text === "post-link message at 3:33 PM")).toBe(true);

    // Bob Device 2 replies, and Alice decrypts the reply.
    await bobDevice2.sendText(ALICE, "reply from new device");
    const aliceAfter = await aliceChat.loadThread(BOB);
    expect(aliceAfter.some((m) => m.text === "reply from new device")).toBe(true);
  });

  it("delivers post-link DM messages when recipient revoked old device and re-linked a new one", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobOld = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobOld.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "before revoke");

    // Bob revokes his old device.
    const bobDevices = await bobOld.listDevices();
    expect(bobDevices.length).toBe(1);
    await bobOld.revokeDevice(bobDevices[0]!.deviceId);

    // Bob links a brand-new device.
    localStorage.clear();
  sessionStorage.clear();
    const bobRelinked = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bobRelinked.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Alice sends after Bob re-linked.
    await aliceChat.sendText(BOB, "after relink");

    await bobRelinked.pollInbox();
    const thread = await bobRelinked.loadThread(ALICE);
    expect(thread.map((m) => m.text)).toEqual(["after relink"]);
    expect(bobRelinked.hasUndecryptableMessages?.(ALICE)).toBe(true);
  });

  it("adds a newly linked member device to an existing group before sending", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobDevice1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobDevice1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("Test Group", [BOB]);
    await aliceChat.sendGroupText(group.id, "group pre-link");

    await bobDevice1.refreshAll();
    const bob1Groups = bobDevice1.listGroups();
    expect(bob1Groups.length).toBe(1);

    // Bob links Device 2 after the group exists.
    localStorage.clear();
  sessionStorage.clear();
    const bobDevice2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bobDevice2.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Alice sends a new message in the group.
    await aliceChat.sendGroupText(group.id, "group post-link");

    await bobDevice2.pollInbox();
    const bob2Group = bobDevice2.listGroups().find((g) => g.topicId === group.topicId);
    expect(bob2Group).toBeTruthy();
    const bob2Msgs = await bobDevice2.loadGroupThread(bob2Group!.id);
    expect(bob2Msgs.map((m) => m.text)).toEqual(["group post-link"]);
    expect(bobDevice2.hasUndecryptableMessages?.(`group:${bob2Group!.id}`)).toBe(true);
  });

  it("renders a single consolidated placeholder in ChatsPage and sensible sidebar preview for undecryptable pre-link history", async () => {
    const selfId = "0.0.9690555";
    const peerId = "0.0.10857167";
    const session = createMemorySession({ accountId: selfId });
    useSession.getState().setSession(session);
    useSession.getState().setThread(peerId, []);
    useSession.getState().setThreadActivity({
      [peerId]: { messageCount: 23, lastMessageAt: "2027-01-01T23:33:00.000Z" },
    });

    const chat = {
      listThreadPeers: () => [peerId],
      listGroups: () => [],
      listCommunities: () => [],
      listServers: () => [],
      relayNotice: () => null,
      getTyping: () => [],
      getReceipts: () => ({}),
      sendTyping: () => {},
      ackReceipts: async () => {},
      onThreadPeers: () => () => {},
      onGroups: () => () => {},
      onCommunities: () => () => {},
      onRealtime: () => () => {},
      onThreadActivity: () => () => {},
      onTyping: () => () => {},
      onReceipts: () => () => {},
      cachedThreadBubbles: () => ({}),
      hasActiveDm: () => false,
      hasKnownDm: () => true,
      hasUndecryptableMessages: (key: string) => key === peerId,
      pollInbox: async () => [],
      loadThread: async () => [],
      lookupWallet: async () => ({ found: true, accountId: peerId, gramDeviceActive: true }),
      openPeer: async () => ({ topicId: "0.0.1000024", status: "ready" }),
      openSelf: async () => ({ topicId: null, status: "" }),
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const runtime = {
      chat,
      connector: { restore: async () => session, connect: async () => session, disconnect: async () => undefined },
      profileProviders: [],
      apiUrl: "https://api.test",
      mirror: {
        getAccount: async () => ({ accountId: selfId, tinybars: 100_000_000n, hbar: "1", keyType: "ED25519", keyHex: "00".repeat(32) }),
        getMessages: async () => [],
        getTransaction: async () => null,
      },
    } as unknown as import("../src/adapters/runtime.js").AppRuntime;

    render(
      <QueryClientProvider client={qc}>
        <RuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/chats/${peerId}`]}>
            <Routes>
              <Route
                path="/chats/:accountId"
                element={
                  <>
                    <ConversationSidebar />
                    <ChatsPage />
                  </>
                }
              />
            </Routes>
          </MemoryRouter>
        </RuntimeProvider>
      </QueryClientProvider>,
    );

    const notices = await screen.findAllByText(
      "Messages from before this device was linked can't be shown",
    );
    expect(notices).toHaveLength(1);
    expect(screen.getByText("Earlier messages can't be shown")).toBeTruthy();
  });
});
