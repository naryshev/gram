import { afterEach, describe, expect, it, vi } from "vitest";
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
      openPeer: vi.fn(async () => ({ topicId: "0.0.1000024", status: "ready" })),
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
    // Kills "Restore openPeer for known DMs" mutation: opening a known null-MLS DM must not call openPeer.
    expect(chat.openPeer).not.toHaveBeenCalled();
  });

  it("F1: converges when Alice and Bob device 1 concurrently commit device sync at the same epoch", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    // Barrier that holds both concurrent MLS_COMMIT POSTs until both senders have built their commit
    // from the exact same epoch, reproducing the real race deterministically.
    let commitPosts = 0;
    let releaseBarrier: (() => void) | null = null;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let armBarrier = false;

    const raceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (armBarrier && req.method === "POST" && /^\/v1\/topics\/[^/]+\/messages$/.test(url.pathname)) {
        const clone = req.clone();
        const body = (await clone.json().catch(() => null)) as { envelope?: string } | null;
        if (body?.envelope) {
          const { decodeBase64Url, decodeEnvelope, EnvelopeKind } = await import("@gram/protocol");
          const raw = decodeBase64Url(body.envelope);
          const env = raw ? decodeEnvelope(raw) : null;
          if (env?.kind === EnvelopeKind.MLS_COMMIT) {
            commitPosts += 1;
            if (commitPosts === 2) {
              armBarrier = false;
              releaseBarrier?.();
            } else if (commitPosts === 1) {
              await barrier;
            }
          }
        }
      }
      return v1.fetch(req);
    };

    const opts = { ...apiChatOptions(v1), fetch: raceFetch };
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, opts);
    const bobDevice1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, opts);

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobDevice1.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "before race");
    await bobDevice1.pollInbox();
    expect((await bobDevice1.loadThread(ALICE)).map((m) => m.text)).toEqual(["before race"]);

    // Bob links device 2 so both Alice and Bob device 1 will try to add Bob device 2 concurrently.
    localStorage.clear();
    sessionStorage.clear();
    const bobDevice2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bobDevice2.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Trigger concurrent sends from Alice and Bob device 1 at the same epoch.
    armBarrier = true;
    await Promise.all([
      aliceChat.sendText(BOB, "from alice concurrent"),
      bobDevice1.sendText(ALICE, "from bob concurrent"),
    ]);

    const aliceAfter = await aliceChat.loadThread(BOB);
    const bob1After = await bobDevice1.loadThread(ALICE);
    await bobDevice2.pollInbox();
    const bob2After = await bobDevice2.loadThread(ALICE);

    // Clear plaintext bubble cache before follow-up sends to prove real post-convergence MLS decryption on ALL devices.
    localStorage.clear();
    await aliceChat.sendText(BOB, "alice follow-up");
    await bobDevice1.sendText(ALICE, "bob1 follow-up");

    const aliceFinal = await aliceChat.loadThread(BOB);
    const bob1Final = await bobDevice1.loadThread(ALICE);
    const bob2Final = await bobDevice2.loadThread(ALICE);

    expect(aliceAfter.some((m) => m.text === "from bob concurrent") || aliceFinal.some((m) => m.text === "from bob concurrent")).toBe(true);
    expect(aliceFinal.some((m) => m.text === "bob1 follow-up")).toBe(true);
    expect(bob1After.some((m) => m.text === "from alice concurrent") || bob1Final.some((m) => m.text === "from alice concurrent")).toBe(true);
    expect(bob1Final.some((m) => m.text === "alice follow-up")).toBe(true);
    expect(bob2After.length + bob2Final.length).toBeGreaterThan(0);
    expect(bob2Final.some((m) => m.text === "alice follow-up")).toBe(true);
    expect(bob2Final.some((m) => m.text === "bob1 follow-up")).toBe(true);
  });

  it("F2: removes a verified-revoked leaf even when no new device is added so revoked device cannot decrypt", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobDevice1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobDevice1.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "before revoke");
    await bobDevice1.pollInbox();
    expect((await bobDevice1.loadThread(ALICE)).map((m) => m.text)).toEqual(["before revoke"]);

    // Bob revokes device 1 and does NOT link any new device.
    const bobDevices = await bobDevice1.listDevices();
    await bobDevice1.revokeDevice(bobDevices[0]!.deviceId);

    // Alice sends again: must commit a remove-only commit for Bob's revoked leaf.
    await aliceChat.sendText(BOB, "after revoke only");

    // Clear plaintext bubble cache so Bob device 1 must actually decrypt from topic.
    localStorage.clear();
    const bob1After = await bobDevice1.loadThread(ALICE);
    expect(bob1After.some((m) => m.text === "after revoke only")).toBe(false);
  });

  it("F3: receiver rejects MLS commits that add an unauthorized account or remove an active unrevoked device", async () => {
    const { createMlsEngine, MlsPolicyError } = await import("../src/lib/mls-chat.js");
    const { generateDevice, loadSuite } = await import("@gram/crypto");
    const { encodeBase64Url: _b64 } = await import("@gram/protocol");
    void _b64;

    const suite = await loadSuite();
    const { createSpikeContext, takeDeviceSecret } = await import("@gram/crypto");
    const tmpCtx = createSpikeContext(suite);
    const aliceMat = await generateDevice(tmpCtx, "mainnet", "0.0.10857167");
    const bobMat = await generateDevice(tmpCtx, "mainnet", "0.0.9690555");
    const charlieMat = await generateDevice(tmpCtx, "mainnet", "0.0.10284152");

    const aliceEngine = await createMlsEngine({
      suite,
      material: aliceMat,
      privatePackage: takeDeviceSecret(aliceMat).privatePackage,
    });
    const bobEngine = await createMlsEngine({
      suite,
      material: bobMat,
      privatePackage: takeDeviceSecret(bobMat).privatePackage,
    });

    for (const dir of [aliceEngine.directory, bobEngine.directory]) {
      for (const m of [aliceMat, bobMat, charlieMat]) {
        const seq = dir.bind({
          network: "mainnet",
          account: m.account,
          deviceId: m.deviceId,
          signaturePublicKey: m.publicPackage.leafNode.signaturePublicKey,
        });
        dir.note(seq, "1700000000.000000001");
      }
    }

    const topicId = "0.0.99001";
    const opened = await aliceEngine.openDirect(bobMat);
    const { frameWelcomeForTopic } = await import("../src/lib/mls-chat.js");
    const { decodeEnvelope } = await import("@gram/protocol");
    const welcomeEnv = decodeEnvelope(frameWelcomeForTopic(topicId, opened.welcomeBytes, opened.tree))!;
    const bobState = await bobEngine.joinWelcome(welcomeEnv.body, bobEngine.directory.head());

    // (a) Unauthorized add of non-member account Charlie in a DM -> must throw MlsPolicyError.
    const badAdd = await aliceEngine.addMembers(opened.state, [charlieMat]);
    await expect(
      bobEngine.decryptApp(
        bobState,
        topicId,
        {
          topicId,
          firstSeq: 2,
          lastSeq: 2,
          consensusTimestamp: "1700000001.000000001",
          payload: badAdd.commitEnvelope,
        },
        { isDm: true, revoked: new Set() },
      ),
    ).rejects.toBeInstanceOf(MlsPolicyError);

    // (b) Unauthorized removal of active unrevoked Bob device in a DM -> must throw MlsPolicyError.
    const badRemove = await aliceEngine.removeAccounts(opened.state, [bobMat.account]);
    await expect(
      bobEngine.decryptApp(
        bobState,
        topicId,
        {
          topicId,
          firstSeq: 3,
          lastSeq: 3,
          consensusTimestamp: "1700000002.000000001",
          payload: badRemove.commitEnvelope,
        },
        { isDm: true, revoked: new Set() },
      ),
    ).rejects.toBeInstanceOf(MlsPolicyError);
  });

  it("F4 + epoch-guard mutation: Welcome cannot replace an existing working DM or downgrade epoch", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "first working msg");
    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((m) => m.text)).toEqual(["first working msg"]);

    // Advance epoch by adding a second Alice device (still active).
    localStorage.clear();
    sessionStorage.clear();
    const aliceSecond = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await aliceSecond.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceChat.sendText(BOB, "second msg after epoch advance");
    expect((await bobChat.loadThread(ALICE)).some((m) => m.text === "second msg after epoch advance")).toBe(true);

    // (a) Replay older Welcome (reset inbox cursor) -> epoch guard must keep Bob on newer epoch.
    localStorage.removeItem(`gram-cursors:${BOB}`);
    await bobChat.pollInbox();
    await aliceChat.sendText(BOB, "third msg after replay");
    expect((await bobChat.loadThread(ALICE)).some((m) => m.text === "third msg after replay")).toBe(true);

    // (b) Alice's second device creates a DIFFERENT MLS group on the same DM while Alice's first device is still active.
    await aliceSecond.openPeer(BOB);
    await bobChat.pollInbox();

    // Bob must still be on the original working DM group and decrypt Alice's original device's message.
    await aliceChat.sendText(BOB, "fourth msg still on original group");
    expect((await bobChat.loadThread(ALICE)).some((m) => m.text === "fourth msg still on original group")).toBe(true);
  });

  it("F5: fails closed when a verified-revoked leaf removal commit fails", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let failCommits = false;
    const flakyFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (failCommits && req.method === "POST" && /^\/v1\/topics\/[^/]+\/messages$/.test(url.pathname)) {
        return new Response(JSON.stringify({ code: "INTERNAL", message: "relay down" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: flakyFetch,
    });
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "initial");
    const bobDevices = await bobChat.listDevices();
    await bobChat.revokeDevice(bobDevices[0]!.deviceId);

    failCommits = true;
    await expect(aliceChat.sendText(BOB, "must not send to revoked device")).rejects.toThrow(
      /revoked device/i,
    );
  });

  it("F6: sendText on a known null-MLS DM polls inbox and joins waiting Welcome instead of failing", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobDevice1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobDevice1.ensureReady(bobWallet, { explicitDeviceLink: true });
    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "hello");

    localStorage.clear();
    sessionStorage.clear();
    const bobDevice2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bobDevice2.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Alice sends so a Welcome is waiting in bobDevice2's inbox, but bobDevice2 hasn't called pollInbox yet.
    await aliceChat.sendText(BOB, "waiting welcome msg");
    expect(bobDevice2.hasKnownDm?.(ALICE)).toBe(true);
    expect(bobDevice2.hasActiveDm?.(ALICE)).toBe(false);

    // Direct sendText on the known null-MLS DM must poll inbox, join the existing group, and succeed!
    const reply = await bobDevice2.sendText(ALICE, "reply without manual pollInbox");
    expect(reply?.text).toBe("reply without manual pollInbox");
    expect((await aliceChat.loadThread(BOB)).some((m) => m.text === "reply without manual pollInbox")).toBe(true);
  });

  it("kills signing-key compare mutation and directory-account scope mutation", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1, aliceWallet, bobWallet } = await makeHarness();
    const charlieKey = PrivateKey.generateED25519();
    const CHARLIE = "0.0.10284152";
    const keys: Record<string, string> = {};
    // Build a mirror that knows Alice, Bob, AND Charlie
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    keys[ALICE] = aliceKey.publicKey.toStringRaw();
    keys[BOB] = bobKey.publicKey.toStringRaw();
    keys[CHARLIE] = charlieKey.publicKey.toStringRaw();
    const mirror3: MirrorClient = {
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
    const makeW = (accountId: string, key: typeof aliceKey) =>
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
    void aliceWallet;
    void bobWallet;
    const wAlice = makeW(ALICE, aliceKey);
    const wBob = makeW(BOB, bobKey);
    const wCharlie = makeW(CHARLIE, charlieKey);

    let poisonBob2DeviceId: string | null = null;
    let charlieKpBlob: string | null = null;
    let poisonedClaimCount = 0;

    const poisonFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/keypackages/claim" && poisonBob2DeviceId && charlieKpBlob) {
        const body = (await req.clone().json().catch(() => ({}))) as { account?: string; deviceId?: string };
        if (body.account === BOB && body.deviceId === poisonBob2DeviceId) {
          poisonedClaimCount += 1;
          // Return Charlie's valid KeyPackage under Bob's deviceId (mismatched signing key!).
          return new Response(
            JSON.stringify({ account: BOB, deviceId: poisonBob2DeviceId, keyPackage: charlieKpBlob, lastResort: true }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (req.method === "PUT" && url.pathname === "/v1/keypackages") {
        const clone = req.clone();
        const body = (await clone.json().catch(() => ({}))) as { packages?: string[] };
        const res = await v1.fetch(req);
        if (body.packages?.[0] && !charlieKpBlob) {
          // Capture after Charlie registers below
        }
        return res;
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: poisonFetch,
    });
    const bob1 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "PUT" && new URL(req.url).pathname === "/v1/keypackages") {
          const body = (await req.clone().json().catch(() => ({}))) as { packages?: string[] };
          if (body.packages?.[0]) charlieKpBlob = body.packages[0];
        }
        return v1.fetch(req);
      },
    });

    await aliceChat.ensureReady(wAlice, { explicitDeviceLink: true });
    await bob1.ensureReady(wBob, { explicitDeviceLink: true });
    await charlieChat.ensureReady(wCharlie, { explicitDeviceLink: true });

    // Put Charlie into Alice's directory bindings via lookupWallet (not a member of Alice-Bob DM!).
    await aliceChat.lookupWallet(CHARLIE);

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "dm msg 1");

    // Link Bob device 2 and poison its KeyPackage claim with Charlie's KeyPackage.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(wBob, { explicitDeviceLink: true });
    const bob2Devices = await bob2.listDevices();
    poisonBob2DeviceId = bob2Devices.at(-1)!.deviceId;

    // Alice sends: (1) must NOT add Charlie (directory-account scope), (2) must reject poisoned KP (signing-key compare).
    await aliceChat.sendText(BOB, "dm msg 2");
    expect(poisonedClaimCount).toBeGreaterThan(0);

    // Charlie must NEVER receive a Welcome for the Alice-Bob DM!
    await charlieChat.pollInbox();
    expect(await charlieChat.loadThread(ALICE)).toEqual([]);
    expect(await charlieChat.loadThread(BOB)).toEqual([]);

    // Bob device 2 must NOT have received a Welcome (poisoned KP was rejected before commit).
    await bob2.pollInbox();
    expect(await bob2.loadThread(ALICE)).toEqual([]);
  });

  it("skips a spoofed server-supplied KeyPackage and still adds the other verified devices", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const charlieKey = PrivateKey.generateED25519();
    const CHARLIE = "0.0.10284152";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys: Record<string, string> = {
      [ALICE]: aliceKey.publicKey.toStringRaw(),
      [BOB]: bobKey.publicKey.toStringRaw(),
      [CHARLIE]: charlieKey.publicKey.toStringRaw(),
    };
    const mirror3: MirrorClient = {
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
    const makeW = (accountId: string, key: typeof aliceKey) =>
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
    const wAlice = makeW(ALICE, aliceKey);
    const wBob = makeW(BOB, bobKey);
    const wCharlie = makeW(CHARLIE, charlieKey);

    let poisonBob2DeviceId: string | null = null;
    let charlieKpBlob: string | null = null;
    let poisonedClaimCount = 0;

    const poisonFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/keypackages/claim" && poisonBob2DeviceId && charlieKpBlob) {
        const body = (await req.clone().json().catch(() => ({}))) as { account?: string; deviceId?: string };
        if (body.account === BOB && body.deviceId === poisonBob2DeviceId) {
          poisonedClaimCount += 1;
          return new Response(
            JSON.stringify({ account: BOB, deviceId: poisonBob2DeviceId, keyPackage: charlieKpBlob, lastResort: true }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: poisonFetch,
    });
    const bob1 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (req.method === "PUT" && new URL(req.url).pathname === "/v1/keypackages") {
          const body = (await req.clone().json().catch(() => ({}))) as { packages?: string[] };
          if (body.packages?.[0]) charlieKpBlob = body.packages[0];
        }
        return v1.fetch(req);
      },
    });

    await aliceChat.ensureReady(wAlice, { explicitDeviceLink: true });
    await bob1.ensureReady(wBob, { explicitDeviceLink: true });
    await charlieChat.ensureReady(wCharlie, { explicitDeviceLink: true });
    await aliceChat.lookupWallet(CHARLIE);

    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(wBob, { explicitDeviceLink: true });
    poisonBob2DeviceId = (await bob2.listDevices()).at(-1)!.deviceId;

    await aliceChat.openPeer(BOB);
    expect(poisonedClaimCount).toBeGreaterThan(0);
    await aliceChat.sendText(BOB, "hello remaining devices");

    await bob2.pollInbox();
    expect(await bob2.loadThread(ALICE)).toEqual([]);

    await charlieChat.pollInbox();
    expect(await charlieChat.loadThread(ALICE)).toEqual([]);
    expect(await charlieChat.loadThread(BOB)).toEqual([]);

    await bob1.pollInbox();
    expect((await bob1.loadThread(ALICE)).some((m) => m.text === "hello remaining devices")).toBe(true);
  });

  it("propagates a non-binding KeyPackage import error instead of skipping the device", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const poisonFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/keypackages/claim") {
        const body = (await req.clone().json().catch(() => ({}))) as { account?: string; deviceId?: string };
        if (body.account === BOB) {
          return new Response(
            JSON.stringify({
              account: BOB,
              deviceId: body.deviceId ?? "0000000000000000",
              keyPackage: encodeBase64Url(new Uint8Array([1, 2, 3, 4])),
              lastResort: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return v1.fetch(req);
    };
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: poisonFetch,
    });
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });
    await expect(aliceChat.openPeer(BOB)).rejects.toThrow(/KeyPackage did not decode/);
  });
});
