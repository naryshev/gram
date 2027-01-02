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

  it("R2-F5a: kills signing-key compare mutation by asserting no MLS_COMMIT is posted on poisoned KeyPackage", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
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
    let dmTopicId: string | null = null;
    let commitsDuringSend = 0;
    let appsDuringSend = 0;
    let countingCommits = false;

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
      if (countingCommits && req.method === "POST" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
        if (body.envelope) {
          const bytes = decodeBase64Url(body.envelope);
          const env = bytes ? decodeEnvelope(bytes) : null;
          if (env?.kind === EnvelopeKind.MLS_COMMIT) commitsDuringSend += 1;
          if (env?.kind === EnvelopeKind.MLS_APP) appsDuringSend += 1;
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

    // Put Charlie in Alice's verified directory so MLS authService would accept Charlie's KeyPackage
    // if the deviceSigningKeyHex comparison were bypassed.
    await aliceChat.lookupWallet(CHARLIE);

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId;
    await aliceChat.sendText(BOB, "dm msg 1");

    // Link Bob device 2 and poison its KeyPackage claim with Charlie's KeyPackage.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(wBob, { explicitDeviceLink: true });
    const bob2Devices = await bob2.listDevices();
    poisonBob2DeviceId = bob2Devices.at(-1)!.deviceId;

    countingCommits = true;
    await aliceChat.sendText(BOB, "dm msg 2");
    countingCommits = false;

    expect(poisonedClaimCount).toBeGreaterThan(0);
    expect(appsDuringSend).toBeGreaterThan(0);
    // Critical: poisoned KeyPackage must be rejected BEFORE posting any MLS_COMMIT.
    expect(commitsDuringSend).toBe(0);
    await bob2.pollInbox();
    expect(await bob2.loadThread(ALICE)).toEqual([]);
  });

  it("R2-F5b: kills directory-account scope mutation by asserting non-roster directory account triggers zero commits", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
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

    let dmTopicId: string | null = null;
    let commitsDuringSend = 0;
    let appsDuringSend = 0;
    let countingCommits = false;

    const spyFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (countingCommits && req.method === "POST" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
        if (body.envelope) {
          const bytes = decodeBase64Url(body.envelope);
          const env = bytes ? decodeEnvelope(bytes) : null;
          if (env?.kind === EnvelopeKind.MLS_COMMIT) commitsDuringSend += 1;
          if (env?.kind === EnvelopeKind.MLS_APP) appsDuringSend += 1;
        }
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: spyFetch,
    });
    const bob1 = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(wAlice, { explicitDeviceLink: true });
    await bob1.ensureReady(wBob, { explicitDeviceLink: true });
    await charlieChat.ensureReady(wCharlie, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId;
    await aliceChat.sendText(BOB, "dm msg 1");

    // Put Charlie into Alice's local directory bindings right before dm msg 2 (not a member of Alice-Bob DM!).
    await aliceChat.lookupWallet(CHARLIE);

    countingCommits = true;
    await aliceChat.sendText(BOB, "dm msg 2");
    countingCommits = false;

    expect(appsDuringSend).toBeGreaterThan(0);
    expect(commitsDuringSend).toBe(0);
    await charlieChat.pollInbox();
    expect(charlieChat.listGroups()).toEqual([]);
    expect(await charlieChat.loadThread(ALICE)).toEqual([]);
    expect(await charlieChat.loadThread(BOB)).toEqual([]);
  });

  it("R2-F1: forged future-epoch MLS_COMMIT does not wedge the thread; subsequent honest messages still load", async () => {
    const { encodeEnvelope, EnvelopeKind } = await import("@gram/protocol");
    const { encode, mlsMessageEncoder, wireformats, protocolVersions, contentTypes } = await import("ts-mls");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let firstCiphertextGroupId: Uint8Array | null = null;
    let aliceAuthHeader: string | null = null;
    const { decodeEnvelope, decodeBase64Url } = await import("@gram/protocol");
    const { peekPrivateMessageEpoch } = await import("../src/lib/mls-chat.js");

    const spyFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      if (auth) aliceAuthHeader = auth;
      if (req.method === "POST" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
        if (body.envelope && !firstCiphertextGroupId) {
          const bytes = decodeBase64Url(body.envelope);
          const peek = bytes ? peekPrivateMessageEpoch(bytes) : null;
          if (peek) firstCiphertextGroupId = peek.groupId;
        }
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: spyFetch,
    });
    let bobConversationsCalls = 0;
    let countBobConversations = false;
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (
          countBobConversations &&
          req.method === "GET" &&
          (url.pathname === "/v1/conversations" || url.pathname === "/v1/directory")
        ) {
          bobConversationsCalls += 1;
        }
        return v1.fetch(req);
      },
    });

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "msg-before-wedge");

    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((m) => m.text)).toContain("msg-before-wedge");
    expect(firstCiphertextGroupId).not.toBeNull();

    // Craft a forged PrivateMessage MLS_COMMIT header with epoch = current + 50n.
    const forgedMls = encode(mlsMessageEncoder, {
      wireformat: wireformats.mls_private_message,
      version: protocolVersions.mls10,
      privateMessage: {
        groupId: firstCiphertextGroupId!,
        epoch: 55n,
        contentType: contentTypes.commit,
        authenticatedData: new Uint8Array(),
        encryptedSenderData: new Uint8Array([1, 2, 3, 4]),
        ciphertext: new Uint8Array([5, 6, 7, 8]),
      },
    });
    const forgedEnv = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: forgedMls,
    });
    // Inject forged commit directly onto the DM topic via v1 topic store (simulating any topic writer).
    const postRes = await v1.fetch(`https://api.test/v1/topics/${dmTopicId}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: aliceAuthHeader!,
      },
      body: JSON.stringify({ envelope: encodeBase64Url(forgedEnv) }),
    });
    expect(postRes.status).toBe(200);
    void decodeEnvelope;

    // Alice sends an honest message after the forged future-epoch commit.
    await aliceChat.sendText(BOB, "honest-after-wedge");

    // Bob must skip the forged commit and still decrypt Alice's honest message!
    countBobConversations = true;
    const bobMsgs = await bobChat.loadThread(ALICE);
    countBobConversations = false;
    expect(bobMsgs.map((m) => m.text)).toContain("honest-after-wedge");
    // Nit F5: garbage/forged MLS_COMMIT with missedAccounts.length === 0 must not amplify via /v1/conversations.
    expect(bobConversationsCalls).toBeLessThanOrEqual(1);
  });

  it("R2-F2: relay read-after-write lag in 2-way concurrent sync does not adopt a losing commit or fork", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let barrierActive = false;
    let commitPosts = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let aliceLagReadsLeft = 0;

    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (barrierActive && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        if (req.method === "POST") {
          const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
          const bytes = body.envelope ? decodeBase64Url(body.envelope) : null;
          const env = bytes ? decodeEnvelope(bytes) : null;
          if (env?.kind === EnvelopeKind.MLS_COMMIT) {
            commitPosts += 1;
            if (commitPosts >= 2) releaseBarrier();
            await barrier;
            // Delay Alice's POST slightly so Bob's commit is ordered first, AND lag Alice's next 2 GETs.
            await new Promise((r) => setTimeout(r, 15));
            aliceLagReadsLeft = 2;
          }
        } else if (req.method === "GET" && aliceLagReadsLeft > 0) {
          aliceLagReadsLeft -= 1;
          // Simulate relay read replica lagging behind POST (empty messages list).
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return v1.fetch(req);
    };

    const bob1Fetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (barrierActive && dmTopicId && req.method === "POST" && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
        const bytes = body.envelope ? decodeBase64Url(body.envelope) : null;
        const env = bytes ? decodeEnvelope(bytes) : null;
        if (env?.kind === EnvelopeKind.MLS_COMMIT) {
          commitPosts += 1;
          if (commitPosts >= 2) releaseBarrier();
          await barrier;
        }
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    const bob1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: bob1Fetch,
    });

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });
    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "seed");
    await bob1.pollInbox();
    await bob1.loadThread(ALICE);

    // Link Bob device 2 so both Alice and Bob1 want to commit an add at the same epoch.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    barrierActive = true;
    await Promise.all([
      aliceChat.sendText(BOB, "alice-under-lag"),
      bob1.sendText(ALICE, "bob-under-lag"),
    ]);
    barrierActive = false;

    // Follow-up messages from both sides must converge without fork!
    await aliceChat.sendText(BOB, "alice-followup");
    await bob1.sendText(ALICE, "bob-followup");

    await bob2.pollInbox();
    const aSeen = (await aliceChat.loadThread(BOB)).map((m) => m.text);
    const b1Seen = (await bob1.loadThread(ALICE)).map((m) => m.text);
    const b2Seen = (await bob2.loadThread(ALICE)).map((m) => m.text);

    expect(aSeen).toContain("bob-followup");
    expect(b1Seen).toContain("alice-followup");
    expect(b2Seen).toContain("alice-followup");
    expect(b2Seen).toContain("bob-followup");
  });

  it("R2-F3: rejects spoofed server group.owner kicking real MLS owner/admin and emits visible system message on valid removal", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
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

    // Spoofed API fetch for Bob & Charlie: reorders conv.members to put BOB first and sets role: "owner" for Bob.
    const spoofConversationsFetch = (forAccount: string): typeof fetch => async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/conversations" && res.ok) {
        const data = (await res.json()) as { conversations: Array<{ members?: string[]; role?: string; kind?: string }> };
        const mutated = {
          ...data,
          conversations: data.conversations.map((c) =>
            c.kind === "group"
              ? {
                  ...c,
                  members: [BOB, ALICE, CHARLIE],
                  role: forAccount === BOB ? "owner" : "member",
                }
              : c,
          ),
        };
        return new Response(JSON.stringify(mutated), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    };

    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: spoofConversationsFetch(BOB),
    });
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: spoofConversationsFetch(CHARLIE),
    });

    await aliceChat.ensureReady(wAlice, { explicitDeviceLink: true });
    await bobChat.ensureReady(wBob, { explicitDeviceLink: true });
    await charlieChat.ensureReady(wCharlie, { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("R2-F3 Group", [BOB, CHARLIE]);
    await bobChat.pollInbox();
    await charlieChat.pollInbox();
    await bobChat.loadThread(`group:${group.id}`);
    await charlieChat.loadThread(`group:${group.id}`);

    // Even though the mocked API told Bob role === "owner", Bob cannot kick real MLS owner Alice!
    const bobGroup = bobChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await expect(bobChat.removeGroupMember(bobGroup.id, ALICE)).rejects.toThrow(/owner|admin/i);

    // Also test the MLS receiver policy directly: an admin/non-admin commit removing the MLS owner leaf
    // must be rejected by assertCommitPolicy regardless of any server-supplied metadata.
    const { createMlsEngine, MlsPolicyError, frameWelcomeForTopic } = await import("../src/lib/mls-chat.js");
    const { generateDevice, loadSuite, createSpikeContext, takeDeviceSecret } = await import("@gram/crypto");
    const { decodeEnvelope } = await import("@gram/protocol");
    const suite = await loadSuite();
    const tmpCtx = createSpikeContext(suite);
    const aMat = await generateDevice(tmpCtx, "mainnet", ALICE);
    const bMat = await generateDevice(tmpCtx, "mainnet", BOB);
    const cMat = await generateDevice(tmpCtx, "mainnet", CHARLIE);
    const aEng = await createMlsEngine({ suite, material: aMat, privatePackage: takeDeviceSecret(aMat).privatePackage });
    const bEng = await createMlsEngine({ suite, material: bMat, privatePackage: takeDeviceSecret(bMat).privatePackage });
    const cEng = await createMlsEngine({ suite, material: cMat, privatePackage: takeDeviceSecret(cMat).privatePackage });
    for (const dir of [aEng.directory, bEng.directory, cEng.directory]) {
      for (const m of [aMat, bMat, cMat]) {
        const seq = dir.bind({
          network: "mainnet",
          account: m.account,
          deviceId: m.deviceId,
          signaturePublicKey: m.publicPackage.leafNode.signaturePublicKey,
        });
        dir.note(seq, "1700000000.000000001");
      }
    }
    const created = await aEng.createGroup([bMat, cMat]);
    const wEnv = decodeEnvelope(frameWelcomeForTopic("0.0.99123", created.welcomeBytes, created.tree))!;
    const bState = await bEng.joinWelcome(wEnv.body, bEng.directory.head());
    const cState = await cEng.joinWelcome(wEnv.body, cEng.directory.head());
    const forgedKick = await bEng.removeAccounts(bState, [ALICE]);
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99123",
        {
          topicId: "0.0.99123",
          firstSeq: 2,
          lastSeq: 2,
          consensusTimestamp: "1700000002.000000001",
          payload: forgedKick.commitEnvelope,
        },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toBeInstanceOf(MlsPolicyError);

    // Valid removal by real owner Alice of non-admin Bob -> Charlie accepts & shows a visible system message.
    await aliceChat.removeGroupMember(group.id, BOB);
    await aliceChat.sendText(`group:${group.id}`, "after-valid-remove");
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    const charlieMsgs = await charlieChat.loadThread(`group:${charlieGroup.id}`);
    expect(charlieMsgs.map((m) => m.text)).toContain("after-valid-remove");
    expect(
      charlieMsgs.some((m) => m.systemEvent?.kind === "group-member-removed" && m.text?.includes(BOB)),
    ).toBe(true);
  });

  it("R2-F4: stale directory on removal commit defers instead of permanently skipping, then accepts after refresh", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const DAVE = "0.0.10284153";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
    const daveKey = PrivateKey.generateED25519();
    const keys: Record<string, string> = {
      [ALICE]: aliceKey.publicKey.toStringRaw(),
      [BOB]: bobKey.publicKey.toStringRaw(),
      [CHARLIE]: charlieKey.publicKey.toStringRaw(),
      [DAVE]: daveKey.publicKey.toStringRaw(),
    };
    const mirror4: MirrorClient = {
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
    const wDave = makeW(DAVE, daveKey);

    // Capture Dave's pre-revocation directory snapshot to serve as a stale response to Charlie.
    let serveStaleDirToCharlie = false;
    let staleResponsesRemaining = 0;
    let cachedStaleDaveDir: unknown = null;
    let staleDirectoryHits = 0;

    const charlieFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const shouldServeStale = (serveStaleDirToCharlie || staleResponsesRemaining > 0) && cachedStaleDaveDir;
      if (shouldServeStale) {
        if (url.pathname === `/v1/directory/${DAVE}`) {
          staleDirectoryHits += 1;
          if (!serveStaleDirToCharlie && staleResponsesRemaining > 0) staleResponsesRemaining -= 1;
          return new Response(JSON.stringify(cachedStaleDaveDir), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/v1/directory" || url.pathname === "/v1/directory/batch") {
          const res = await v1.fetch(req);
          if (res.ok) {
            const body = (await res.json()) as { results: Array<{ account: string; directory: unknown }> };
            if (body.results.some((r) => r.account === DAVE)) {
              staleDirectoryHits += 1;
              if (!serveStaleDirToCharlie && staleResponsesRemaining > 0) staleResponsesRemaining -= 1;
            }
            return new Response(
              JSON.stringify({
                results: body.results.map((r) =>
                  r.account === DAVE ? { account: DAVE, directory: cachedStaleDaveDir } : r,
                ),
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return res;
        }
      }
      return v1.fetch(req);
    };

    const bobChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const aliceChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: charlieFetch,
    });
    const daveChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await bobChat.ensureReady(wBob, { explicitDeviceLink: true });
    await aliceChat.ensureReady(wAlice, { explicitDeviceLink: true });
    await charlieChat.ensureReady(wCharlie, { explicitDeviceLink: true });
    await daveChat.ensureReady(wDave, { explicitDeviceLink: true });

    // Snapshot Dave's active directory before revocation.
    const daveDirRes = await v1.fetch(`https://api.test/v1/directory/${DAVE}`);
    cachedStaleDaveDir = await daveDirRes.json();

    // Owner Bob creates 4-person group; Alice, Charlie, Dave join.
    const group = await bobChat.createGroup("R2-F4 Group", [ALICE, CHARLIE, DAVE]);
    await aliceChat.pollInbox();
    await charlieChat.pollInbox();
    await daveChat.pollInbox();
    const aliceGroup = aliceChat.listGroups().find((g) => g.topicId === group.topicId)!;
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await aliceChat.loadThread(`group:${aliceGroup.id}`);
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    // Dave revokes his device; non-admin Alice syncs & sends (posting a remove-only commit for Dave).
    const daveDevices = await daveChat.listDevices();
    await daveChat.revokeDevice(daveDevices[0]!.deviceId);
    await aliceChat.pollInbox();
    await aliceChat.sendText(`group:${aliceGroup.id}`, "after-dave-revoke");

    // Charlie loads across 2 consecutive stale reloads while API serves a stale directory without Dave's revocation.
    serveStaleDirToCharlie = true;
    const stale1 = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
    const stale2 = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
    expect(staleDirectoryHits).toBeGreaterThanOrEqual(2);
    expect(stale1).not.toContain("after-dave-revoke");
    expect(stale2).not.toContain("after-dave-revoke");

    // API directory is still stale on reload 3's initial syncDirectory(), then heals for decryptWithRevocationRefresh's
    // forced syncDirectory(true) — proving the in-loop reload is what recovers Charlie (kills skip-directory-reload)!
    serveStaleDirToCharlie = false;
    staleResponsesRemaining = 1;
    await bobChat.loadThread(`group:${group.id}`);
    await bobChat.sendText(`group:${group.id}`, "much-later-message");

    const charlieLater = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
    expect(charlieLater).toContain("after-dave-revoke");
    expect(charlieLater).toContain("much-later-message");
  });

  it("P114-F1: rejects non-admin 0xff01 GroupContextExtensions mutation, owner change, and admin removing owner", async () => {
    const { createMlsEngine, MlsPolicyError, frameWelcomeForTopic } = await import("../src/lib/mls-chat.js");
    const {
      generateDevice,
      loadSuite,
      createSpikeContext,
      takeDeviceSecret,
      POLICY_EXTENSION_TYPE,
      mlsContext,
      authServiceFor,
      addProposals,
      exportedRatchetTree,
    } = await import("@gram/crypto");
    const { decodeEnvelope, encodeEnvelope, EnvelopeKind } = await import("@gram/protocol");
    const { createGroup, createCommit, encode, mlsMessageEncoder, defaultProposalTypes, makeCustomExtension } = await import("ts-mls");

    const ALICE = "0.0.10857167";
    const BOB = "0.0.9690555";
    const CHARLIE = "0.0.10284152";
    const DAVE = "0.0.10284153";

    const suite = await loadSuite();
    const tmpCtx = createSpikeContext(suite);
    const aMat = await generateDevice(tmpCtx, "mainnet", ALICE);
    const bMat = await generateDevice(tmpCtx, "mainnet", BOB);
    const cMat = await generateDevice(tmpCtx, "mainnet", CHARLIE);
    const dMat = await generateDevice(tmpCtx, "mainnet", DAVE);

    const aEng = await createMlsEngine({ suite, material: aMat, privatePackage: takeDeviceSecret(aMat).privatePackage });
    const bEng = await createMlsEngine({ suite, material: bMat, privatePackage: takeDeviceSecret(bMat).privatePackage });
    const cEng = await createMlsEngine({ suite, material: cMat, privatePackage: takeDeviceSecret(cMat).privatePackage });
    const dEng = await createMlsEngine({ suite, material: dMat, privatePackage: takeDeviceSecret(dMat).privatePackage });

    for (const dir of [aEng.directory, bEng.directory, cEng.directory, dEng.directory]) {
      for (const m of [aMat, bMat, cMat, dMat]) {
        const seq = dir.bind({
          network: "mainnet",
          account: m.account,
          deviceId: m.deviceId,
          signaturePublicKey: m.publicPackage.leafNode.signaturePublicKey,
        });
        dir.note(seq, "1700000000.000000001");
      }
    }

    // Create a group whose 0xff01 policy has owner=ALICE and admins=[ALICE, DAVE] (BOB & CHARLIE are non-admins).
    const initialPolicyExt = makeCustomExtension({
      extensionType: POLICY_EXTENSION_TYPE,
      extensionData: new TextEncoder().encode(
        JSON.stringify({ v: 1, network: "mainnet", owner: ALICE, admins: [ALICE, DAVE] }),
      ),
    });
    const asOf = aEng.directory.head();
    let aState = await createGroup({
      context: {
        cipherSuite: aEng.ctx.cipherSuite,
        authService: authServiceFor(aEng.ctx, asOf, { network: "mainnet" }),
      },
      groupId: crypto.getRandomValues(new Uint8Array(32)),
      keyPackage: aMat.publicPackage,
      privateKeyPackage: takeDeviceSecret(aMat).privatePackage,
      extensions: [initialPolicyExt],
    });
    const adds = await addProposals(aEng.ctx, aState, [bMat.publicPackage, cMat.publicPackage, dMat.publicPackage], asOf);
    const created = await createCommit({
      context: mlsContext(aEng.ctx, aState, asOf),
      state: aState,
      extraProposals: adds,
      ratchetTreeExtension: false,
    });
    aState = created.newState;
    const tree = await exportedRatchetTree(aEng.ctx, aState);
    const wEnv = decodeEnvelope(
      frameWelcomeForTopic("0.0.99201", encode(mlsMessageEncoder, created.welcome!), tree),
    )!;
    const bState = await bEng.joinWelcome(wEnv.body, bEng.directory.head());
    const cState = await cEng.joinWelcome(wEnv.body, cEng.directory.head());
    const dState = await dEng.joinWelcome(wEnv.body, dEng.directory.head());

    // (a) Non-admin Bob tries to overwrite 0xff01 via group_context_extensions (proposalType 7) -> REJECTED!
    const bobGce = await createCommit({
      context: mlsContext(bEng.ctx, bState, bEng.directory.head()),
      state: bState,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: [
              makeCustomExtension({
                extensionType: POLICY_EXTENSION_TYPE,
                extensionData: new TextEncoder().encode(
                  JSON.stringify({ v: 1, network: "mainnet", owner: BOB, admins: [BOB] }),
                ),
              }),
            ],
          },
        },
      ],
      ratchetTreeExtension: false,
    });
    const bobGceEnv = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: encode(mlsMessageEncoder, bobGce.commit),
    });
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99201",
        { topicId: "0.0.99201", firstSeq: 2, lastSeq: 2, consensusTimestamp: "1700000002.000000001", payload: bobGceEnv },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toThrow(MlsPolicyError);

    // (b) Admin Dave tries to mutate 0xff01 to change owner or drop ALICE -> REJECTED!
    const daveGce = await createCommit({
      context: mlsContext(dEng.ctx, dState, dEng.directory.head()),
      state: dState,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: [
              makeCustomExtension({
                extensionType: POLICY_EXTENSION_TYPE,
                extensionData: new TextEncoder().encode(
                  JSON.stringify({ v: 1, network: "mainnet", owner: DAVE, admins: [DAVE] }),
                ),
              }),
            ],
          },
        },
      ],
      ratchetTreeExtension: false,
    });
    const daveGceEnv = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: encode(mlsMessageEncoder, daveGce.commit),
    });
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99201",
        { topicId: "0.0.99201", firstSeq: 3, lastSeq: 3, consensusTimestamp: "1700000003.000000001", payload: daveGceEnv },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toThrow(MlsPolicyError);

    // (c) Admin Dave tries to kick owner ALICE directly -> REJECTED (kills allow-owner-removal mutation)!
    const daveKickOwner = await dEng.removeAccounts(dState, [ALICE]);
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99201",
        { topicId: "0.0.99201", firstSeq: 4, lastSeq: 4, consensusTimestamp: "1700000004.000000001", payload: daveKickOwner.commitEnvelope },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toThrow(MlsPolicyError);

    // (d) Admin Dave tries to add a non-member account (EVE) to 0xff01 admins -> REJECTED!
    const EVE = "0.0.10284159";
    const daveAddNonMemberAdmin = await createCommit({
      context: mlsContext(dEng.ctx, dState, dEng.directory.head()),
      state: dState,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: [
              makeCustomExtension({
                extensionType: POLICY_EXTENSION_TYPE,
                extensionData: new TextEncoder().encode(
                  JSON.stringify({ v: 1, network: "mainnet", owner: ALICE, admins: [ALICE, DAVE, EVE] }),
                ),
              }),
            ],
          },
        },
      ],
      ratchetTreeExtension: false,
    });
    const daveNonMemberEnv = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: encode(mlsMessageEncoder, daveAddNonMemberAdmin.commit),
    });
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99201",
        { topicId: "0.0.99201", firstSeq: 5, lastSeq: 5, consensusTimestamp: "1700000005.000000001", payload: daveNonMemberEnv },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toThrow(MlsPolicyError);

    // (e) Admin Dave tries to mutate 0xff01 network ("testnet") -> REJECTED (kills r4-drop-v-network-check)!
    const daveMutateNetwork = await createCommit({
      context: mlsContext(dEng.ctx, dState, dEng.directory.head()),
      state: dState,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: [
              makeCustomExtension({
                extensionType: POLICY_EXTENSION_TYPE,
                extensionData: new TextEncoder().encode(
                  JSON.stringify({ v: 1, network: "testnet", owner: ALICE, admins: [ALICE, DAVE] }),
                ),
              }),
            ],
          },
        },
      ],
      ratchetTreeExtension: false,
    });
    const daveMutateNetEnv = encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_COMMIT,
      offchain: false,
      body: encode(mlsMessageEncoder, daveMutateNetwork.commit),
    });
    await expect(
      cEng.decryptApp(
        cState,
        "0.0.99201",
        { topicId: "0.0.99201", firstSeq: 6, lastSeq: 6, consensusTimestamp: "1700000006.000000001", payload: daveMutateNetEnv },
        { isDm: false, revoked: new Set() },
      ),
    ).rejects.toThrow(MlsPolicyError);
  });

  it("P114-F2: relay lag exceeding backoff persists pendingCommit, fails closed, and converges without fork on retry", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let lagAllAliceGets = false;
    let countRetryCommits = false;
    let commitsDuringRetry = 0;

    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (lagAllAliceGets && req.method === "GET" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (countRetryCommits && req.method === "POST" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
        const bytes = body.envelope ? decodeBase64Url(body.envelope) : null;
        const env = bytes ? decodeEnvelope(bytes) : null;
        if (env?.kind === EnvelopeKind.MLS_COMMIT) commitsDuringRetry += 1;
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    const bob1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "seed");
    await bob1.pollInbox();
    await bob1.loadThread(ALICE);

    // Link Bob device 2 and revoke Bob device 1 so Alice posts a sync commit.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    // Lag ALL GETs for Alice past the entire backoff loop (>3.5s) -> must fail closed and persist pendingCommit.
    // (Also kills drop-lastseq mutation alone: without !observedPosted, send 1 would not throw!)
    lagAllAliceGets = true;
    await expect(aliceChat.sendText(BOB, "fail-closed-under-long-lag")).rejects.toThrow(/confirm commit ordering/i);

    // While still lagging, a second send must ALSO fail closed (never send on unresolved pendingCommit).
    await expect(aliceChat.sendText(BOB, "still-lagging")).rejects.toThrow(/previous group update|confirm commit ordering/i);

    // Bob1 loads and applies Alice's already-posted commit at E -> E+1 BEFORE Alice retries.
    await bob1.loadThread(ALICE);

    // Lag clears: Alice's retry MUST adopt pendingCommit (0 new MLS_COMMITs!) and converge with Bob1 & Bob2!
    lagAllAliceGets = false;
    countRetryCommits = true;
    await aliceChat.sendText(BOB, "secret-retry-after-lag");
    countRetryCommits = false;
    expect(commitsDuringRetry).toBe(0);
    await bob1.loadThread(ALICE);
    await bob1.sendText(ALICE, "bob1-after-lag");
    await bob2.pollInbox();

    const aSeen = (await aliceChat.loadThread(BOB)).map((m) => m.text);
    const b1Seen = (await bob1.loadThread(ALICE)).map((m) => m.text);
    const b2Seen = (await bob2.loadThread(ALICE)).map((m) => m.text);

    expect(aSeen).toContain("bob1-after-lag");
    expect(b1Seen).toContain("secret-retry-after-lag");
    expect(b2Seen).toContain("secret-retry-after-lag");
    expect(b2Seen).toContain("bob1-after-lag");
  }, 15_000);

  it("P114-F3: transient sequence gap defers cursor advancement instead of permanently skipping a missing commit", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let dropCommitOnce = false;
    let droppedSeq: number | null = null;

    const bob1Fetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (dropCommitOnce && req.method === "GET" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages` && res.ok) {
        const data = (await res.json()) as { messages: Array<{ firstSeq: number; lastSeq: number; payload: string }> };
        const commitMsg = data.messages.find((m) => {
          const bytes = decodeBase64Url(m.payload);
          const env = bytes ? decodeEnvelope(bytes) : null;
          return env?.kind === EnvelopeKind.MLS_COMMIT;
        });
        if (commitMsg) {
          droppedSeq = commitMsg.lastSeq;
          return new Response(
            JSON.stringify({ messages: data.messages.filter((m) => m.lastSeq !== commitMsg.lastSeq) }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return res;
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bob1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: bob1Fetch,
    });

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "seed-before-gap");
    await bob1.pollInbox();
    expect((await bob1.loadThread(ALICE)).map((m) => m.text)).toContain("seed-before-gap");

    // Link Bob2 so Alice posts an MLS_COMMIT (seq N) + MLS_APP (seq N+1).
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.sendText(BOB, "after-gap-1");

    // Omit the MLS_COMMIT once on Bob1's read (returning only seq N+1 MLS_APP).
    dropCommitOnce = true;
    const try1 = (await bob1.loadThread(ALICE)).map((m) => m.text);
    expect(droppedSeq).not.toBeNull();
    expect(try1).not.toContain("after-gap-1");

    // Gap heals: Bob1 must apply seq N and decrypt both messages!
    dropCommitOnce = false;
    await aliceChat.sendText(BOB, "after-gap-healed");
    const try2 = (await bob1.loadThread(ALICE)).map((m) => m.text);
    expect(try2).toContain("after-gap-1");
    expect(try2).toContain("after-gap-healed");
  });

  it("P114-F5: receiver without new member directory binding refreshes directory on admin-add and emits member-added notice", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const DAVE = "0.0.10284153";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
    const daveKey = PrivateKey.generateED25519();
    const keys: Record<string, string> = {
      [ALICE]: aliceKey.publicKey.toStringRaw(),
      [BOB]: bobKey.publicKey.toStringRaw(),
      [CHARLIE]: charlieKey.publicKey.toStringRaw(),
      [DAVE]: daveKey.publicKey.toStringRaw(),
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

    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const daveChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(makeW(ALICE, aliceKey), { explicitDeviceLink: true });
    await bobChat.ensureReady(makeW(BOB, bobKey), { explicitDeviceLink: true });
    await charlieChat.ensureReady(makeW(CHARLIE, charlieKey), { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("P114-F5 Group", [BOB, CHARLIE]);
    await charlieChat.pollInbox();
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    // Dave links AFTER Charlie has already loaded the group (Charlie has NEVER seen Dave's directory binding).
    await daveChat.ensureReady(makeW(DAVE, daveKey), { explicitDeviceLink: true });

    // Real owner Alice adds Dave and sends a message.
    await aliceChat.addGroupMembers(group.id, [DAVE]);
    await aliceChat.sendText(`group:${group.id}`, "welcome-dave");

    // Charlie loads without manually looking up Dave -> must refresh directory, accept commit, emit notice, and decrypt!
    const charlieMsgs = await charlieChat.loadThread(`group:${charlieGroup.id}`);
    expect(charlieMsgs.map((m) => m.text)).toContain("welcome-dave");
    expect(
      charlieMsgs.some((m) => m.systemEvent?.kind === "group-member-added" && m.text?.includes(DAVE)),
    ).toBe(true);
  });

  it("kills restore-owner-union mutation: spoofed server group.owner cannot authorize kicking a non-admin member", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const DAVE = "0.0.10284153";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
    const daveKey = PrivateKey.generateED25519();
    const keys: Record<string, string> = {
      [ALICE]: aliceKey.publicKey.toStringRaw(),
      [BOB]: bobKey.publicKey.toStringRaw(),
      [CHARLIE]: charlieKey.publicKey.toStringRaw(),
      [DAVE]: daveKey.publicKey.toStringRaw(),
    };
    const mirror4: MirrorClient = {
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

    let bobAuthHeader: string | null = null;
    // Spoof /v1/conversations for Charlie so Charlie's local group.owner is set to BOB (reordered members[0])!
    const charlieSpoofFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/conversations" && res.ok) {
        const data = (await res.json()) as { conversations: Array<{ members?: string[]; role?: string; kind?: string }> };
        return new Response(
          JSON.stringify({
            ...data,
            conversations: data.conversations.map((c) =>
              c.kind === "group"
                ? { ...c, members: [BOB, ALICE, CHARLIE, DAVE], role: "member" }
                : c,
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return res;
    };

    const bobStore = storeFactory();
    const bobChat = createChatService(mirror4, "0.0.77", bobStore, undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const auth = req.headers.get("authorization");
        if (auth) bobAuthHeader = auth;
        return v1.fetch(req);
      },
    });
    const aliceChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieStore = storeFactory();
    const charlieReg = createChatService(mirror4, "0.0.77", charlieStore, undefined, apiChatOptions(v1));
    const daveChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(makeW(ALICE, aliceKey), { explicitDeviceLink: true });
    await bobChat.ensureReady(makeW(BOB, bobKey), { explicitDeviceLink: true });
    await charlieReg.ensureReady(makeW(CHARLIE, charlieKey), { explicitDeviceLink: true });
    await daveChat.ensureReady(makeW(DAVE, daveKey), { explicitDeviceLink: true });

    // Alice creates group; then Charlie's fresh client session runs syncServerGroups with spoofed
    // /v1/conversations BEFORE pollInbox, setting Charlie's local group.owner = BOB!
    const group = await aliceChat.createGroup("Spoof Owner Group", [BOB, CHARLIE, DAVE]);
    await bobChat.pollInbox();
    const charlieChat = createChatService(mirror4, "0.0.77", charlieStore, undefined, {
      ...apiChatOptions(v1),
      fetch: charlieSpoofFetch,
    });
    await charlieChat.ensureReady(makeW(CHARLIE, charlieKey), { explicitDeviceLink: true });
    // Now Charlie's group.owner is BOB (from spoofed /v1/conversations), while MLS 0xff01 owner is ALICE.
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    expect(charlieGroup.owner).toBe(BOB);
    await charlieChat.pollInbox();
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    // Bob constructs a raw MLS commit kicking non-admin DAVE using Bob's persisted MLS state & device key!
    const { importWrappedState } = await import("@gram/crypto");
    const { loadDevice } = await import("../src/lib/device-keys.js");
    const { createMlsEngine } = await import("../src/lib/mls-chat.js");
    const bobDevice = (await loadDevice(bobStore(`${BOB}:device`), BOB))!;
    const bobMlsState = await importWrappedState(bobStore(`${BOB}:${group.topicId}`));
    const bobEng = await createMlsEngine(bobDevice);
    // Bind Alice, Bob, Charlie, Dave into bobEng.directory so Bob can build the commit + app message.
    const rawDirRes = await v1.fetch(`https://api.test/v1/directory?accounts=${ALICE},${BOB},${CHARLIE},${DAVE}`);
    const rawDir = (await rawDirRes.json()) as { results: Array<{ account: string; directory: { devices: Array<{ deviceId: string; binding: { text: string }; hcs: { consensusTimestamp: string } }> } }> };
    const { parseBindingText } = await import("@gram/protocol");
    for (const row of rawDir.results) {
      for (const dev of row.directory.devices) {
        const parsed = parseBindingText(dev.binding.text);
        if (!parsed) continue;
        const rawKey = Uint8Array.from(parsed.deviceSigningKeyHex.match(/../g)!.map((h) => parseInt(h, 16)));
        const seq = bobEng.directory.bind({ network: "mainnet", account: row.account, deviceId: dev.deviceId, signaturePublicKey: rawKey });
        bobEng.directory.note(seq, dev.hcs.consensusTimestamp);
      }
    }
    const kicked = await bobEng.removeAccounts(bobMlsState, [DAVE]);
    const enc = await bobEng.encryptBytes(
      kicked.state,
      new TextEncoder().encode(JSON.stringify({ v: 1, t: "text", body: "bob-kicked-dave-via-spoofed-owner" })),
    );
    await v1.fetch(`https://api.test/v1/topics/${group.topicId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: bobAuthHeader! },
      body: JSON.stringify({ envelope: encodeBase64Url(kicked.commitEnvelope) }),
    });
    await v1.fetch(`https://api.test/v1/topics/${group.topicId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: bobAuthHeader! },
      body: JSON.stringify({ envelope: encodeBase64Url(enc.envelope) }),
    });

    // Charlie MUST reject Bob's commit (ignoring spoofed group.owner = BOB) and NOT decrypt Bob's post-kick message!
    const charlieMsgs = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
    expect(charlieMsgs).not.toContain("bob-kicked-dave-via-spoofed-owner");
  });

  it("R3-F1: malicious removal of active unrevoked leaf does not permanently wedge honest receivers after bounded window", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284152";
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const charlieKey = PrivateKey.generateED25519();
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

    let bobAuthHeader: string | null = null;
    let maliciousCommitSeq: number | null = null;
    let shiftHonestTimestamp = false;
    let groupTopicId: string | null = null;

    const bobStore = storeFactory();
    const bobChat = createChatService(mirror3, "0.0.77", bobStore, undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const auth = req.headers.get("authorization");
        if (auth) bobAuthHeader = auth;
        return v1.fetch(req);
      },
    });
    const aliceChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    // Shift consensusTimestamp of messages after maliciousCommitSeq by +35s on Charlie's reads to simulate
    // deterministic consensus time advancing past the 30s revocation-deferral bound without sleeping 30s.
    const charlieChat = createChatService(mirror3, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        const res = await v1.fetch(req);
        if (
          shiftHonestTimestamp &&
          maliciousCommitSeq !== null &&
          groupTopicId &&
          req.method === "GET" &&
          url.pathname === `/v1/topics/${groupTopicId}/messages` &&
          res.ok
        ) {
          const data = (await res.json()) as {
            messages: Array<{ lastSeq: number; consensusTimestamp: string }>;
          };
          const shifted = {
            messages: data.messages.map((m) => {
              if (m.lastSeq > maliciousCommitSeq!) {
                const [sec, nano = "000000000"] = m.consensusTimestamp.split(".");
                return { ...m, consensusTimestamp: `${Number(sec) + 35}.${nano}` };
              }
              return m;
            }),
          };
          return new Response(JSON.stringify(shifted), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return res;
      },
    });

    await aliceChat.ensureReady(makeW(ALICE, aliceKey), { explicitDeviceLink: true });
    await bobChat.ensureReady(makeW(BOB, bobKey), { explicitDeviceLink: true });
    await charlieChat.ensureReady(makeW(CHARLIE, charlieKey), { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("R3-F1 DoS Group", [BOB, CHARLIE]);
    groupTopicId = group.topicId;
    await bobChat.pollInbox();
    await charlieChat.pollInbox();
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    // Malicious non-admin Bob posts a raw MLS_COMMIT removing active, unrevoked Alice!
    const { importWrappedState } = await import("@gram/crypto");
    const { loadDevice } = await import("../src/lib/device-keys.js");
    const { createMlsEngine } = await import("../src/lib/mls-chat.js");
    const { parseBindingText } = await import("@gram/protocol");
    const bobDevice = (await loadDevice(bobStore(`${BOB}:device`), BOB))!;
    const bobMlsState = await importWrappedState(bobStore(`${BOB}:${group.topicId}`));
    const bobEng = await createMlsEngine(bobDevice);
    const rawDirRes = await v1.fetch(`https://api.test/v1/directory?accounts=${ALICE},${BOB},${CHARLIE}`);
    const rawDir = (await rawDirRes.json()) as {
      results: Array<{
        account: string;
        directory: { devices: Array<{ deviceId: string; binding: { text: string }; hcs: { consensusTimestamp: string } }> };
      }>;
    };
    for (const row of rawDir.results) {
      for (const dev of row.directory.devices) {
        const parsed = parseBindingText(dev.binding.text);
        if (!parsed) continue;
        const rawKey = Uint8Array.from(parsed.deviceSigningKeyHex.match(/../g)!.map((h) => parseInt(h, 16)));
        const seq = bobEng.directory.bind({
          network: "mainnet",
          account: row.account,
          deviceId: dev.deviceId,
          signaturePublicKey: rawKey,
        });
        bobEng.directory.note(seq, dev.hcs.consensusTimestamp);
      }
    }
    const maliciousKick = await bobEng.removeAccounts(bobMlsState, [ALICE]);
    const postRes = await v1.fetch(`https://api.test/v1/topics/${group.topicId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: bobAuthHeader! },
      body: JSON.stringify({ envelope: encodeBase64Url(maliciousKick.commitEnvelope) }),
    });
    const posted = (await postRes.json()) as { lastSeq: number };
    maliciousCommitSeq = posted.lastSeq;

    // Honest Alice sends a message after Bob's malicious commit.
    await aliceChat.sendText(`group:${group.id}`, "honest-after-malicious-remove");

    // R4-F3: Even if the relay forges a +35s later-message consensus timestamp, the local wait-time bound
    // must NOT expire early!
    shiftHonestTimestamp = true;
    const realNow = Date.now.bind(Date);
    let nowOffsetMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffsetMs);
    try {
      // 1st reload at t=0: defers (refreshes = 1, local wait = 0ms).
      const try1 = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
      expect(try1).not.toContain("honest-after-malicious-remove");

      // 2nd reload at t=5s: STILL defers (local wait = 5s < 30s despite forged +35s consensus timestamp!).
      nowOffsetMs = 5_000;
      const try2Early = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
      expect(try2Early).not.toContain("honest-after-malicious-remove");

      // 3rd reload at t=35s (refreshes >= 2 AND local wait >= 30s): parks Bob's malicious commit,
      // advances cursor, and decrypts Alice's honest epoch-E message!
      nowOffsetMs = 35_000;
      const try3 = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
      expect(try3).toContain("honest-after-malicious-remove");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("R3-F2: dropped postedSeq clears pendingCommit on lastSeq > postedSeq and on 60s TTL; corrupted metadata is discarded", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    const droppedCommitSeqs = new Set<number>();
    let captureAndDropNextCommit = false;
    let quietRelay = false;

    const aliceStore = storeFactory();
    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages`) {
        if (captureAndDropNextCommit && req.method === "POST") {
          const body = (await req.clone().json().catch(() => ({}))) as { envelope?: string };
          const bytes = body.envelope ? decodeBase64Url(body.envelope) : null;
          const env = bytes ? decodeEnvelope(bytes) : null;
          const res = await v1.fetch(req);
          if (env?.kind === EnvelopeKind.MLS_COMMIT && res.ok) {
            const posted = (await res.clone().json()) as { lastSeq: number };
            droppedCommitSeqs.add(posted.lastSeq);
            captureAndDropNextCommit = false;
          }
          return res;
        }
        if (quietRelay && req.method === "GET") {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (droppedCommitSeqs.size > 0 && req.method === "GET") {
          const res = await v1.fetch(req);
          if (res.ok) {
            const data = (await res.json()) as { messages: Array<{ lastSeq: number }> };
            return new Response(
              JSON.stringify({ messages: data.messages.filter((m) => !droppedCommitSeqs.has(m.lastSeq)) }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return res;
        }
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    const bob1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "seed-r3f2");
    await bob1.pollInbox();
    await bob1.loadThread(ALICE);

    // Link Bob2 so Alice posts an MLS_COMMIT, but relay permanently omits that postedSeq on Alice's GETs.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    captureAndDropNextCommit = true;
    await expect(aliceChat.sendText(BOB, "dropped-seq-send")).rejects.toThrow(/confirm commit ordering/i);
    expect(droppedCommitSeqs.size).toBe(1);

    // (a1) Verify future-dated createdAt (> now + 5s) is discarded on restore (kills r4-drop-future-createdAt-check).
    const metaKey = `gram-pending-commits:${ALICE}`;
    const savedMeta = JSON.parse(localStorage.getItem(metaKey) ?? "{}") as Record<string, Record<string, unknown>>;
    expect(savedMeta[dmTopicId]).toBeDefined();
    localStorage.setItem(
      metaKey,
      JSON.stringify({ ...savedMeta, [dmTopicId]: { ...savedMeta[dmTopicId], createdAt: Date.now() + 60_000 } }),
    );
    const aliceFuture = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    await aliceFuture.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceFuture.loadThread(BOB);
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeUndefined();

    // (a2) Verify invalid inbox topic ID in StoredPendingCommitMeta is discarded on restore (kills r4-drop-inbox-topic-validation).
    localStorage.setItem(
      metaKey,
      JSON.stringify({ ...savedMeta, [dmTopicId]: { ...savedMeta[dmTopicId], inboxes: ["not-a-topic"] } }),
    );
    const aliceBadInbox = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    await aliceBadInbox.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceBadInbox.loadThread(BOB);
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeUndefined();

    // (a3) Verify corrupted StoredPendingCommitMeta (mismatched baseEpoch) is discarded on restore.
    const tampered = { ...savedMeta, [dmTopicId]: { ...savedMeta[dmTopicId], baseEpoch: "999" } };
    localStorage.setItem(metaKey, JSON.stringify(tampered));

    // Fresh Alice instance restores thread -> must discard tampered metadata cleanly.
    const aliceReloaded = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    await aliceReloaded.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceReloaded.loadThread(BOB);
    const afterDiscard = JSON.parse(localStorage.getItem(metaKey) ?? "{}") as Record<string, unknown>;
    expect(afterDiscard[dmTopicId]).toBeUndefined();

    // (b) Trigger a dropped commit on aliceReloaded, then verify 60s TTL clears deadlock and sendText recovers!
    // Force directory refresh via lookupWallet so aliceReloaded sees bob2's unadded device.
    await aliceReloaded.lookupWallet(BOB);
    captureAndDropNextCommit = true;
    await expect(aliceReloaded.sendText(BOB, "dropped-seq-ttl")).rejects.toThrow(/confirm commit ordering/i);
    expect(droppedCommitSeqs.size).toBe(2);

    // Backdate createdAt by 65s in localStorage and reload into a fresh instance while relay STILL drops postedSeq!
    const meta2 = JSON.parse(localStorage.getItem(metaKey) ?? "{}") as Record<string, Record<string, unknown>>;
    expect(meta2[dmTopicId]).toBeDefined();
    meta2[dmTopicId]!.createdAt = Date.now() - 65_000;
    localStorage.setItem(metaKey, JSON.stringify(meta2));

    const aliceAfterTtl = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    await aliceAfterTtl.ensureReady(aliceWallet, { explicitDeviceLink: true });
    // Relay still drops the old commit seq, so recovery MUST come from 60s TTL expiry!
    const recovered = await aliceAfterTtl.sendText(BOB, "recovered-after-ttl");
    expect(recovered?.text).toBe("recovered-after-ttl");
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeUndefined();
    droppedCommitSeqs.clear();

    // (c) Verify lastSeq > postedSeq also clears pendingCommit when relay dropped postedSeq and a later message arrives.
    localStorage.clear();
    sessionStorage.clear();
    const bob3 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob3.ensureReady(bobWallet, { explicitDeviceLink: true });
    const aliceSeqGap = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    await aliceSeqGap.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await aliceSeqGap.loadThread(BOB);
    captureAndDropNextCommit = true;
    await expect(aliceSeqGap.sendText(BOB, "dropped-seq-gap")).rejects.toThrow(/confirm commit ordering/i);
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeDefined();

    // Bob1 posts a message at a higher sequence number (lastSeq > postedSeq).
    await bob1.loadThread(ALICE);
    await bob1.sendText(ALICE, "bob-later-seq");

    // Alice loads thread: sees lastSeq > postedSeq, clears stuck pendingCommit, and can send again!
    await aliceSeqGap.loadThread(BOB);
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeUndefined();

    // (d) In-memory TTL clear in syncThreadDevices WITHOUT reload (kills r4-drop-sync-cursor-ttl-clear):
    droppedCommitSeqs.clear();
    await aliceSeqGap.loadThread(BOB);
    localStorage.clear();
    sessionStorage.clear();
    const bob4 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob4.ensureReady(bobWallet, { explicitDeviceLink: true });
    await aliceSeqGap.lookupWallet(BOB);
    captureAndDropNextCommit = true;
    await expect(aliceSeqGap.sendText(BOB, "in-memory-ttl-drop")).rejects.toThrow(/confirm commit ordering/i);
    // Advance Date.now by +65s on the SAME in-memory instance (no reload!) while relay still drops postedSeq.
    const realNow = Date.now.bind(Date);
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 65_000);
    // Quiet relay returns no messages for the first GET (inside syncThreadDevices's catchUpThreadEnvelopes),
    // then resumes so the new commit/app message can confirm!
    quietRelay = true;
    try {
      const p = aliceSeqGap.sendText(BOB, "in-memory-ttl-recovered");
      // Release quietRelay after catchUpThreadEnvelopes's initial GET so the newly posted commit can confirm.
      setTimeout(() => {
        quietRelay = false;
      }, 50);
      const sent = await p;
      expect(sent?.text).toBe("in-memory-ttl-recovered");
    } finally {
      quietRelay = false;
      nowSpy.mockRestore();
      droppedCommitSeqs.clear();
    }
  }, 25_000);

  it("R4-F1a: late directory revocation (>30s) parks commit durably; after reload + directory heal, commit applies and messages decrypt", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284161";
    const DAVE = "0.0.10284162";
    const keys: Record<string, ReturnType<typeof PrivateKey.generateED25519>> = {
      [ALICE]: PrivateKey.generateED25519(),
      [BOB]: PrivateKey.generateED25519(),
      [CHARLIE]: PrivateKey.generateED25519(),
      [DAVE]: PrivateKey.generateED25519(),
    };
    const mirror4: MirrorClient = {
      async getAccount(accountId) {
        const k = keys[accountId];
        if (!k) return null;
        return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex: k.publicKey.toStringRaw() };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };
    const makeW = (accountId: string) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const sig = keys[accountId]!.sign(
            new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`),
          );
          return { signatureMapB64url: encodeBase64Url(sig) };
        },
        async executeTransaction() {
          return { transactionId: `${accountId}@1700000000.000000001` };
        },
      });

    let hideDaveRevocation = false;
    let cachedStaleDaveDir: unknown = null;
    const charlieStore = storeFactory();
    const charlieFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/directory" && res.ok) {
        const data = (await res.json()) as {
          results: Array<{ account: string; directory: unknown }>;
        };
        if (!hideDaveRevocation) {
          const daveRow = data.results.find((row) => row.account === DAVE && row.directory);
          if (daveRow) cachedStaleDaveDir = daveRow.directory;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            results: data.results.map((row) =>
              row.account === DAVE && cachedStaleDaveDir
                ? { ...row, directory: cachedStaleDaveDir }
                : row,
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return res;
    };

    const aliceChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror4, "0.0.77", charlieStore, undefined, {
      ...apiChatOptions(v1),
      fetch: charlieFetch,
    });
    const daveChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(makeW(ALICE), { explicitDeviceLink: true });
    await bobChat.ensureReady(makeW(BOB), { explicitDeviceLink: true });
    await charlieChat.ensureReady(makeW(CHARLIE), { explicitDeviceLink: true });
    await daveChat.ensureReady(makeW(DAVE), { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("R4-F1 Late Revocation Group", [BOB, CHARLIE, DAVE]);
    await bobChat.pollInbox();
    await charlieChat.pollInbox();
    await daveChat.pollInbox();
    const bobGroup = bobChat.listGroups().find((g) => g.topicId === group.topicId)!;
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await bobChat.loadThread(`group:${bobGroup.id}`);
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    // Dave revokes his device legitimately while Charlie's directory hides the revocation!
    hideDaveRevocation = true;
    const daveDevices = await daveChat.listDevices();
    expect(daveDevices.length).toBeGreaterThan(0);
    await daveChat.revokeDevice(daveDevices[0]!.deviceId);

    // Bob syncs directory (sees Dave's revocation), removes Dave via syncThreadDevices, and sends at epoch E+1!
    await bobChat.lookupWallet(DAVE);
    await bobChat.sendText(`group:${bobGroup.id}`, "after-dave-revoked");

    // Charlie's directory lags > 30s (hiding Dave's revocation):
    const realNow = Date.now.bind(Date);
    let nowOffsetMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffsetMs);
    try {
      // t=0: defers (refreshes = 1)
      expect((await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text)).not.toContain(
        "after-dave-revoked",
      );
      // t=15s: still defers (refreshes = 2, wait = 15s < 30s)
      nowOffsetMs = 15_000;
      expect((await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text)).not.toContain(
        "after-dave-revoked",
      );
      // t=35s: bound expires -> Charlie PARKS the removal commit durably in localStorage!
      nowOffsetMs = 35_000;
      await charlieChat.loadThread(`group:${charlieGroup.id}`);
      const parked = JSON.parse(localStorage.getItem(`gram-parked-revocations:${CHARLIE}`) ?? "{}") as Record<
        string,
        unknown[]
      >;
      expect((parked[group.topicId] ?? []).length).toBeGreaterThan(0);
    } finally {
      nowSpy.mockRestore();
    }

    // Full page/service reload (charlieReloaded with same charlieStore), THEN directory heals,
    // and Bob posts "after-dir-healed"!
    hideDaveRevocation = false;
    await bobChat.sendText(`group:${bobGroup.id}`, "after-dir-healed");

    const charlieReloaded = createChatService(mirror4, "0.0.77", charlieStore, undefined, {
      ...apiChatOptions(v1),
      fetch: charlieFetch,
    });
    await charlieReloaded.ensureReady(makeW(CHARLIE), { explicitDeviceLink: true });
    await charlieReloaded.pollInbox();
    const reloadedGroup = charlieReloaded.listGroups().find((g) => g.topicId === group.topicId)!;
    const msgs = (await charlieReloaded.loadThread(`group:${reloadedGroup.id}`)).map((m) => m.text);

    // Charlie MUST apply the parked removal commit, rewind cursor, and decrypt BOTH post-removal messages!
    expect(msgs).toContain("after-dave-revoked");
    expect(msgs).toContain("after-dir-healed");
    // Parked queue for this topic is now cleared!
    const parkedAfter = JSON.parse(localStorage.getItem(`gram-parked-revocations:${CHARLIE}`) ?? "{}") as Record<
      string,
      unknown[]
    >;
    expect(parkedAfter[group.topicId]).toBeUndefined();
    // Verify Dave is actually removed from Charlie's MLS state!
    const { importWrappedState } = await import("@gram/crypto");
    const { accountsFromState } = await import("../src/lib/mls-chat.js");
    const charlieMls = await importWrappedState(charlieStore(`${CHARLIE}:${group.topicId}`));
    expect(accountsFromState(charlieMls)).not.toContain(DAVE);
  }, 25_000);

  it("R4-F1b: offline catch-up of 10-minute-old removal commit gets full local grace period and requires >= 2 refreshes", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const { ALICE, BOB, v1 } = await makeHarness();
    const CHARLIE = "0.0.10284163";
    const DAVE = "0.0.10284164";
    const keys: Record<string, ReturnType<typeof PrivateKey.generateED25519>> = {
      [ALICE]: PrivateKey.generateED25519(),
      [BOB]: PrivateKey.generateED25519(),
      [CHARLIE]: PrivateKey.generateED25519(),
      [DAVE]: PrivateKey.generateED25519(),
    };
    const mirror4: MirrorClient = {
      async getAccount(accountId) {
        const k = keys[accountId];
        if (!k) return null;
        return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex: k.publicKey.toStringRaw() };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };
    const makeW = (accountId: string) =>
      createMemorySession({
        accountId,
        async signMessage(message: string) {
          const sig = keys[accountId]!.sign(
            new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`),
          );
          return { signatureMapB64url: encodeBase64Url(sig) };
        },
        async executeTransaction() {
          return { transactionId: `${accountId}@1700000000.000000001` };
        },
      });

    let hideDaveRevocation = false;
    let cachedStaleDaveDir: unknown = null;
    let groupTopicId: string | null = null;
    let advanceClockOnFirstDirSync = false;
    const realNow = Date.now.bind(Date);
    let nowOffsetMs = 0;

    const charlieFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (req.method === "GET" && url.pathname === "/v1/directory" && res.ok) {
        const data = (await res.json()) as {
          results: Array<{ account: string; directory: unknown }>;
        };
        if (!hideDaveRevocation) {
          const daveRow = data.results.find((row) => row.account === DAVE && row.directory);
          if (daveRow) cachedStaleDaveDir = daveRow.directory;
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (advanceClockOnFirstDirSync) {
          // Simulate a slow 35s directory refresh so elapsed >= 30s with refreshes === 1 (kills r4-drop-2-sync-check!)
          nowOffsetMs += 35_000;
        }
        return new Response(
          JSON.stringify({
            results: data.results.map((row) =>
              row.account === DAVE && cachedStaleDaveDir
                ? { ...row, directory: cachedStaleDaveDir }
                : row,
            ),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      void groupTopicId;
      return res;
    };

    const aliceChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const charlieChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, {
      ...apiChatOptions(v1),
      fetch: charlieFetch,
    });
    const daveChat = createChatService(mirror4, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(makeW(ALICE), { explicitDeviceLink: true });
    await bobChat.ensureReady(makeW(BOB), { explicitDeviceLink: true });
    await charlieChat.ensureReady(makeW(CHARLIE), { explicitDeviceLink: true });
    await daveChat.ensureReady(makeW(DAVE), { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("R4-F1b Offline Old Commit", [BOB, CHARLIE, DAVE]);
    groupTopicId = group.topicId;
    await bobChat.pollInbox();
    await charlieChat.pollInbox();
    await daveChat.pollInbox();
    const bobGroup = bobChat.listGroups().find((g) => g.topicId === group.topicId)!;
    const charlieGroup = charlieChat.listGroups().find((g) => g.topicId === group.topicId)!;
    await bobChat.loadThread(`group:${bobGroup.id}`);
    await charlieChat.loadThread(`group:${charlieGroup.id}`);

    hideDaveRevocation = true;
    const daveDevices = await daveChat.listDevices();
    await daveChat.revokeDevice(daveDevices[0]!.deviceId);
    await bobChat.lookupWallet(DAVE);
    await bobChat.sendText(`group:${bobGroup.id}`, "offline-catchup-msg");

    // Charlie comes back online 10 minutes AFTER the commit was posted:
    nowOffsetMs = 600_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffsetMs);
    try {
      // 1st load: even if the 1st refresh takes 35s AND commit is 10 minutes old,
      // refreshes === 1 < 2 -> MUST STILL DEFER and NOT park yet (kills r4-drop-2-sync-check)!
      advanceClockOnFirstDirSync = true;
      await charlieChat.loadThread(`group:${charlieGroup.id}`);
      advanceClockOnFirstDirSync = false;
      const parkedAfter1 = JSON.parse(localStorage.getItem(`gram-parked-revocations:${CHARLIE}`) ?? "{}") as Record<
        string,
        unknown[]
      >;
      expect(parkedAfter1[group.topicId]).toBeUndefined();

      // Directory heals before 2nd load -> Charlie applies the 10-minute-old removal commit immediately!
      hideDaveRevocation = false;
      const msgs = (await charlieChat.loadThread(`group:${charlieGroup.id}`)).map((m) => m.text);
      expect(msgs).toContain("offline-catchup-msg");
    } finally {
      nowSpy.mockRestore();
    }
  }, 20_000);

  it("R4-F2: sequence gap lasting >30s stalls and marks out-of-sync without skipping, then backfills cleanly without forking", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let hideCommit = false;
    let hiddenSeq: number | null = null;

    const bob1Store = storeFactory();
    const bob1Fetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const res = await v1.fetch(req);
      if (hideCommit && req.method === "GET" && dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages` && res.ok) {
        const data = (await res.json()) as { messages: Array<{ lastSeq: number; payload: string }> };
        const commitMsg = data.messages.find((m) => {
          const bytes = decodeBase64Url(m.payload);
          const env = bytes ? decodeEnvelope(bytes) : null;
          return env?.kind === EnvelopeKind.MLS_COMMIT;
        });
        if (commitMsg) {
          hiddenSeq = commitMsg.lastSeq;
          return new Response(
            JSON.stringify({ messages: data.messages.filter((m) => m.lastSeq !== commitMsg.lastSeq) }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return res;
    };

    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bob1 = createChatService(mirror, "0.0.77", bob1Store, undefined, {
      ...apiChatOptions(v1),
      fetch: bob1Fetch,
    });

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "before-45s-gap");
    await bob1.pollInbox();
    expect((await bob1.loadThread(ALICE)).map((m) => m.text)).toContain("before-45s-gap");

    // Link Bob2 so Alice posts MLS_COMMIT (seq N) + "after-gap-1" (seq N+1).
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.lookupWallet(BOB);
    await aliceChat.sendText(BOB, "after-gap-1");

    // Hide seq N for 45 seconds across 3 loads (exceeding old 30s bound):
    hideCommit = true;
    const realNow = Date.now.bind(Date);
    let nowOffsetMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffsetMs);
    try {
      await bob1.loadThread(ALICE);
      expect(hiddenSeq).not.toBeNull();
      expect(bob1.isThreadOutOfSync?.(ALICE)).toBe(false);

      nowOffsetMs = 15_000;
      await bob1.loadThread(ALICE);

      nowOffsetMs = 45_000;
      await bob1.loadThread(ALICE);
      // Stalled past 30s -> marked out-of-sync, cursor MUST NOT have skipped past hiddenSeq!
      expect(bob1.isThreadOutOfSync?.(ALICE)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }

    // Gap heals after 45s & Alice sends "after-gap-healed" -> Bob1 backfills and decrypts BOTH without forking!
    hideCommit = false;
    await aliceChat.sendText(BOB, "after-gap-healed");
    const healed = (await bob1.loadThread(ALICE)).map((m) => m.text);
    expect(healed).toContain("after-gap-1");
    expect(healed).toContain("after-gap-healed");
    expect(bob1.isThreadOutOfSync?.(ALICE)).toBe(false);
  }, 20_000);

  it("R4-N1: adopt-path rejects mismatched payload at postedSeq and losing commit after epoch advance", async () => {
    const { decodeEnvelope, decodeBase64Url, EnvelopeKind } = await import("@gram/protocol");
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();

    let dmTopicId: string | null = null;
    let aliceAuthHeader: string | null = null;
    let lagAliceGets = false;
    let spoofSeq: number | null = null;
    let spoofPayload: string | null = null;

    const aliceStore = storeFactory();
    const aliceFetch: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      if (auth) aliceAuthHeader = auth;
      if (dmTopicId && url.pathname === `/v1/topics/${dmTopicId}/messages` && req.method === "GET") {
        if (lagAliceGets) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const res = await v1.fetch(req);
        if (spoofSeq !== null && spoofPayload && res.ok) {
          const data = (await res.json()) as { messages: Array<{ lastSeq: number; payload: string }> };
          return new Response(
            JSON.stringify({
              messages: data.messages.map((m) =>
                m.lastSeq === spoofSeq ? { ...m, payload: spoofPayload! } : m,
              ),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return res;
      }
      return v1.fetch(req);
    };

    const aliceChat = createChatService(mirror, "0.0.77", aliceStore, undefined, {
      ...apiChatOptions(v1),
      fetch: aliceFetch,
    });
    const bob1 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bob1.ensureReady(bobWallet, { explicitDeviceLink: true });

    const opened = await aliceChat.openPeer(BOB);
    dmTopicId = opened.topicId!;
    await aliceChat.sendText(BOB, "seed-adopt");
    await bob1.pollInbox();
    await bob1.loadThread(ALICE);

    // Link Bob2 so Alice posts a commit, lag Alice's GETs so pendingCommit is saved.
    localStorage.clear();
    sessionStorage.clear();
    const bob2 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob2.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.lookupWallet(BOB);
    lagAliceGets = true;
    await expect(aliceChat.sendText(BOB, "lagged-adopt-1")).rejects.toThrow(/confirm commit ordering/i);

    const metaKey = `gram-pending-commits:${ALICE}`;
    const meta = JSON.parse(localStorage.getItem(metaKey) ?? "{}") as Record<
      string,
      { postedSeq: number; baseEpoch: string; commitB64: string }
    >;
    expect(meta[dmTopicId]).toBeDefined();
    const savedPostedSeq = meta[dmTopicId]!.postedSeq;

    // (a) Compromised relay swaps the payload at postedSeq with a different valid envelope (Bob's app msg):
    // Alice MUST NOT adopt pendingCommit (kills r4-drop-commit-bytes-binding)!
    await bob1.sendText(ALICE, "bob-payload-at-spoofed-seq");
    const rawMsgs = (
      await (
        await v1.fetch(`https://api.test/v1/topics/${dmTopicId}/messages`, {
          headers: { authorization: aliceAuthHeader! },
        })
      ).json()
    ) as {
      messages: Array<{ lastSeq: number; payload: string }>;
    };
    const bobAppMsg = rawMsgs.messages.find((m) => {
      if (m.lastSeq <= savedPostedSeq) return false;
      const bytes = decodeBase64Url(m.payload);
      const env = bytes ? decodeEnvelope(bytes) : null;
      return env?.kind === EnvelopeKind.MLS_APP;
    })!;
    spoofSeq = savedPostedSeq;
    spoofPayload = bobAppMsg.payload;
    lagAliceGets = false;

    const { importWrappedState } = await import("@gram/crypto");
    const epochBefore = (await importWrappedState(aliceStore(`${ALICE}:${dmTopicId}`))).groupContext.epoch;
    await aliceChat.loadThread(BOB);
    const epochAfterSpoof = (await importWrappedState(aliceStore(`${ALICE}:${dmTopicId}`))).groupContext.epoch;
    // Epoch must NOT have jumped to baseEpoch + 1n via spoofed payload adoption!
    expect(epochAfterSpoof).toBe(epochBefore);
    expect(JSON.parse(localStorage.getItem(metaKey) ?? "{}")[dmTopicId]).toBeUndefined();
    spoofSeq = null;
    spoofPayload = null;

    // (b) Concurrent losing commit: Bob1 posts a winning commit at seq K (advancing E -> E+1),
    // while Alice's pendingCommit (baseEpoch = E) is at postedSeq > K. When Alice catches up,
    // thread.mls.epoch is already E+1 !== pending.baseEpoch -> Alice MUST NOT adopt pendingCommit
    // (kills r4-drop-epoch-equals-base & r4-drop-adopt-binding)!
    const bob1Msgs = await bob1.loadThread(ALICE);
    expect(bob1Msgs.length).toBeGreaterThan(0);
    // Link Bob3 so both Alice and Bob1 want to commit from the same epoch.
    localStorage.clear();
    sessionStorage.clear();
    const bob3 = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    await bob3.ensureReady(bobWallet, { explicitDeviceLink: true });
    await aliceChat.lookupWallet(BOB);
    await bob1.lookupWallet(BOB);

    // Bob1 commits first and sends a message at the new epoch.
    await bob1.sendText(ALICE, "bob1-won-epoch");
    // Alice lags so her commit (built before seeing Bob1's commit) lands AFTER Bob1's winning commit.
    lagAliceGets = true;
    await expect(aliceChat.sendText(BOB, "alice-lost-race")).rejects.toThrow(/confirm commit ordering/i);
    lagAliceGets = false;

    // Alice loads thread: sees Bob1's winning commit FIRST, then her own losing commit at postedSeq.
    // Must keep Bob1's state (NOT overwrite with her losing pendingCommit!) and decrypt "bob1-won-epoch"!
    const aliceMsgs = (await aliceChat.loadThread(BOB)).map((m) => m.text);
    expect(aliceMsgs).toContain("bob1-won-epoch");
  }, 25_000);
});
