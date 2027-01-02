import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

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
  localStorage.clear();
  sessionStorage.clear();
});

async function makeHarness() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const aliceKey = PrivateKey.generateED25519();
  const bobKey = PrivateKey.generateED25519();
  const ALICE = "0.0.910001";
  const BOB = "0.0.910002";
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

describe("CB-05 invitee decrypts messages sent immediately after group creation", () => {
  it("joins a 2-member group from the inbox Welcome and decrypts both immediate messages", async () => {
    const { BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    const group = await aliceChat.createGroup("QA Core Group", [BOB]);
    await aliceChat.sendGroupText(group.id, "d1e-grp-a1");
    await aliceChat.sendGroupText(group.id, "d1e-grp-a2");

    await bobChat.pollInbox();
    const bobGroup = bobChat.listGroups().find((item) => item.topicId === group.topicId);
    expect(bobGroup).toBeTruthy();
    const bobMsgs = await bobChat.loadGroupThread(bobGroup!.id);
    expect(bobMsgs.map((item) => item.text)).toEqual(["d1e-grp-a1", "d1e-grp-a2"]);
  });

  it("still joins the group when the invitee already has a DM with the creator", async () => {
    const { ALICE, BOB, v1, mirror, aliceWallet, bobWallet } = await makeHarness();
    const aliceChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));
    const bobChat = createChatService(mirror, "0.0.77", storeFactory(), undefined, apiChatOptions(v1));

    await aliceChat.ensureReady(aliceWallet, { explicitDeviceLink: true });
    await bobChat.ensureReady(bobWallet, { explicitDeviceLink: true });

    await aliceChat.openPeer(BOB);
    await aliceChat.sendText(BOB, "dm before group");
    await bobChat.pollInbox();
    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(["dm before group"]);

    const group = await aliceChat.createGroup("QA Core Group", [BOB]);
    await aliceChat.sendGroupText(group.id, "d1e-grp-a1");
    await aliceChat.sendGroupText(group.id, "d1e-grp-a2");

    // Inbox poll can run before the next conversations refresh, matching the QA open-group path.
    await bobChat.pollInbox();
    await bobChat.refreshAll();
    const bobGroup = bobChat.listGroups().find((item) => item.topicId === group.topicId);
    expect(bobGroup).toBeTruthy();
    expect((await bobChat.loadGroupThread(bobGroup!.id)).map((item) => item.text)).toEqual([
      "d1e-grp-a1",
      "d1e-grp-a2",
    ]);
    expect((await bobChat.loadThread(ALICE)).map((item) => item.text)).toEqual(["dm before group"]);
  });
});
