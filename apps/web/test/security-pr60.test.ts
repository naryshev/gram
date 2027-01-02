import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createMemoryBlobStore } from "../src/adapters/blob-store.js";
import type { WalletConnector, WalletSession } from "../src/adapters/interfaces.js";
import { decodeAppMessage, encodeEditMessage } from "../src/lib/app-message.js";
import { createGramApiSession, readStoredTokens, writeStoredTokens } from "../src/lib/api-session.js";
import { createChatService, type ChatBubble } from "../src/lib/chat-service.js";
import { friendsStorageKey } from "../src/lib/friends.js";
import { pendingGroupMembersStorageKey } from "../src/lib/group-pending.js";
import { indexedDbKeyStore } from "../src/lib/keystore-idb.js";
import {
  MAX_PENDING_BYTES_PER_ACCOUNT,
  MAX_PENDING_PER_ACCOUNT,
  PENDING_CONTROL_TTL_MS,
  acceptPayloadMessageId,
  applyDeleteToBubbles,
  applyEditToBubbles,
  bufferPendingControl,
  drainPendingControls,
  pendingControlStats,
  pendingControlsStorageKey,
  readPendingControls,
} from "../src/lib/message-control.js";
import { notificationsStorageKey } from "../src/lib/notifications.js";
import { invitesStorageKey, serversStorageKey } from "../src/lib/servers.js";
import {
  clearLiveWalletSessionsForTests,
  perAccountStorageKeys,
  sessionForStoredAccount,
} from "../src/lib/multi-account.js";
import { createDevice } from "../src/lib/device-keys.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

// ---------------------------------------------------------------- helpers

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

const accountKeys = new Map<string, string>();

function createFakeLedger() {
  const topics = new Map<string, Array<{ payload: Uint8Array; consensusTimestamp: string }>>();
  const entities = new Map<string, string>();
  let nextTopic = 8000;
  let nextTx = 1;
  let clock = 0;
  const ledger = {
    mirror: null as unknown as MirrorClient,
    async execute(accountId: string, bytes: Uint8Array) {
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } = await import(
        "@hiero-ledger/sdk"
      );
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const transactionId = `${accountId}@${1_700_000_000 + nextTx}.00000000${nextTx}`;
      nextTx += 1;
      if (tx instanceof TopicCreateTransaction) {
        const topicId = `0.0.${nextTopic++}`;
        topics.set(topicId, []);
        entities.set(transactionId, topicId);
      } else if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload = message instanceof Uint8Array ? message : new Uint8Array(message ?? []);
        const list = topics.get(topicId) ?? [];
        clock += 1;
        list.push({
          payload,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(clock).padStart(9, "0")}`,
        });
        topics.set(topicId, list);
      }
      return { transactionId };
    },
  };
  ledger.mirror = {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages(topicId, options = {}) {
      const rows = topics.get(topicId) ?? [];
      const after = options.afterSequence ?? 0;
      return rows.flatMap((row, index) => {
        const sequence = index + 1;
        if (sequence <= after) return [];
        return [
          {
            topicId,
            firstSeq: sequence,
            lastSeq: sequence,
            consensusTimestamp: row.consensusTimestamp,
            payload: row.payload,
          },
        ];
      });
    },
    async getTransaction(transactionId) {
      const entityId = entities.get(transactionId) ?? null;
      if (!entityId) return null;
      return {
        transactionId,
        entityId,
        consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
        result: "SUCCESS",
        transfers: [],
      };
    },
  };
  return ledger;
}

async function walletSession(accountId: string, ledger: ReturnType<typeof createFakeLedger>) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
    executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
  });
}

/** Minimal in-memory IndexedDB with getAllKeys, enough for the keystore. */
function installMockIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  function makeRequest<T>(run: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  }
  const fakeIdb = {
    open() {
      const req = {
        result: undefined as unknown as IDBDatabase,
        error: null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null,
        onblocked: null,
      };
      const handle = {
        onversionchange: null,
        onclose: null,
        close() {},
        objectStoreNames: { contains: (name: string) => stores.has(name) },
        createObjectStore(name: string) {
          if (!stores.has(name)) stores.set(name, new Map());
        },
        transaction(names: string | string[]) {
          const list = Array.isArray(names) ? names : [names];
          const tx = {
            error: null,
            oncomplete: null as ((ev: Event) => void) | null,
            onerror: null,
            onabort: null,
            objectStore(name: string) {
              if (!list.includes(name) || !stores.has(name)) throw new Error(`Store ${name} not found`);
              const map = stores.get(name)!;
              return {
                get: (key: string) => makeRequest(() => map.get(key)),
                getAllKeys: () => makeRequest(() => [...map.keys()]),
                put: (value: unknown, key: string) =>
                  makeRequest(() => {
                    map.set(key, value);
                    return key;
                  }),
                add: (value: unknown, key: string) =>
                  makeRequest(() => {
                    if (map.has(key)) throw new Error("ConstraintError");
                    map.set(key, value);
                    return key;
                  }),
                delete: (key: string) =>
                  makeRequest(() => {
                    map.delete(key);
                    return undefined;
                  }),
                clear: () =>
                  makeRequest(() => {
                    map.clear();
                    return undefined;
                  }),
              };
            },
          };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.(new Event("complete"))));
          return tx as unknown as IDBTransaction;
        },
      };
      req.result = handle as unknown as IDBDatabase;
      queueMicrotask(() => {
        if (stores.size === 0) req.onupgradeneeded?.(new Event("upgradeneeded"));
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb, configurable: true, writable: true });
  return { stores };
}

const originalIndexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearLiveWalletSessionsForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalIndexedDbDescriptor) {
    Object.defineProperty(globalThis, "indexedDB", originalIndexedDbDescriptor);
  } else {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
});

const A = "0.0.1001";
const B = "0.0.10010";

// ---------------------------------------------------------------- C1

describe("C1: signing out one account removes all of its local data", () => {
  it("derives the per-account keys from each module's key builder", () => {
    const keys = perAccountStorageKeys(A);
    expect(keys).toContain(`gram-group-pending-members:${A}`);
    expect(keys).toContain(`gram-thread-notifications:${A}`);
    expect(keys).toContain(`gram-invites:${A}`);
    expect(pendingGroupMembersStorageKey(A)).toBe(`gram-group-pending-members:${A}`);
    expect(notificationsStorageKey(A)).toBe(`gram-thread-notifications:${A}`);
    expect(invitesStorageKey(A)).toBe(`gram-invites:${A}`);
  });

  it("signOutAccount clears A's storage keys and keystore namespace and leaves B intact", async () => {
    const mock = installMockIndexedDb();
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      null,
      () => memoryKeyStore(),
    );
    const seeded = [
      friendsStorageKey,
      pendingGroupMembersStorageKey,
      notificationsStorageKey,
      serversStorageKey,
      invitesStorageKey,
      (id: string) => `gram-bubbles:${id}`,
      (id: string) => `gram-message-ux:${id}`,
      pendingControlsStorageKey,
    ];
    for (const key of seeded) {
      localStorage.setItem(key(A), JSON.stringify({ owner: "A" }));
      localStorage.setItem(key(B), JSON.stringify({ owner: "B" }));
    }
    writeStoredTokens(A, { access: "a", refresh: "ra" });
    writeStoredTokens(B, { access: "b", refresh: "rb" });

    // Device secret + MLS state for A, B (B's id has A as a prefix) and a look-alike.
    const aDevice = indexedDbKeyStore(`${A}:device`);
    const aTopic = indexedDbKeyStore(`${A}:0.0.555`);
    const bDevice = indexedDbKeyStore(`${B}:device`);
    const bTopic = indexedDbKeyStore(`${B}:0.0.555`);
    await aDevice.put("device-secret", new Uint8Array([1]));
    await aTopic.put("mls-state", new Uint8Array([2]));
    await bDevice.put("device-secret", new Uint8Array([3]));
    await bTopic.put("mls-state", new Uint8Array([4]));
    const wrap = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await aTopic.putKey("mls-wrap", wrap);
    await bTopic.putKey("mls-wrap", wrap);
    expect(mock.stores.get("bytes")?.size).toBe(4);

    await chat.signOutAccount!(A);

    for (const key of seeded) {
      expect(localStorage.getItem(key(A)), key(A)).toBeNull();
      expect(localStorage.getItem(key(B)), key(B)).not.toBeNull();
    }
    expect(readStoredTokens(A)).toBeNull();
    expect(readStoredTokens(B)).toEqual({ access: "b", refresh: "rb" });

    const byteKeys = [...(mock.stores.get("bytes")?.keys() ?? [])].sort();
    const keyKeys = [...(mock.stores.get("keys")?.keys() ?? [])].sort();
    expect(byteKeys).toEqual([`${B}:0.0.555:mls-state`, `${B}:device:device-secret`]);
    expect(keyKeys).toEqual([`${B}:0.0.555:mls-wrap`]);
    expect(await bDevice.get("device-secret")).toEqual(new Uint8Array([3]));
  });
});

// ---------------------------------------------------------------- C2

describe("C2: pending-controls buffer is bounded and validated", () => {
  const edit = (n: number, thread = "t") => ({
    kind: "edit" as const,
    sender: "0.0.2002",
    targetId: `missing-${thread}-${n}`,
    rev: 1,
    body: "x",
    at: "2026-12-30T18:00:00.000Z",
  });

  it("caps total entries per account across threads", () => {
    for (let t = 0; t < 10; t++) {
      for (let n = 0; n < 100; n++) bufferPendingControl(A, `thread-${t}`, edit(n, `${t}`));
    }
    const stats = pendingControlStats(A);
    expect(stats.entries).toBeLessThanOrEqual(MAX_PENDING_PER_ACCOUNT);
    expect(stats.entries).toBeGreaterThan(0);
    // Other accounts have their own budget.
    bufferPendingControl(B, "thread-0", edit(1));
    expect(pendingControlStats(B).entries).toBe(1);
  });

  it("caps total bytes per account", () => {
    const big = "y".repeat(8 * 1024);
    for (let t = 0; t < 5; t++) {
      for (let n = 0; n < 40; n++) {
        bufferPendingControl(A, `thread-${t}`, { ...edit(n, `${t}`), body: big });
      }
    }
    const stats = pendingControlStats(A);
    expect(stats.bytes).toBeLessThanOrEqual(MAX_PENDING_BYTES_PER_ACCOUNT);
    expect(stats.entries).toBeGreaterThan(0);
  });

  it("drops entries older than the TTL", () => {
    const now = Date.now();
    bufferPendingControl(A, "0.0.3003", edit(1), now - PENDING_CONTROL_TTL_MS - 1000);
    bufferPendingControl(A, "0.0.3003", edit(2), now - 1000);
    const store = readPendingControls(A, now);
    expect(store["0.0.3003"]?.map((item) => item.targetId)).toEqual(["missing-t-2"]);

    // Expired entries are not applied when the target finally shows up.
    bufferPendingControl(A, "0.0.3003", { ...edit(3), targetId: "late" }, now - PENDING_CONTROL_TTL_MS - 1);
    const drained = drainPendingControls(A, "0.0.3003", [
      { id: "late", from: "0.0.2002", text: "orig", consensusTimestamp: "1.1" },
    ]);
    expect(drained.bubbles[0]?.text).toBe("orig");
  });

  it("drops malformed stored entries on load", () => {
    localStorage.setItem(
      pendingControlsStorageKey(A),
      JSON.stringify({
        "0.0.3003": [
          { kind: "edit", sender: "0.0.2002", targetId: "ok", rev: 1, body: "fine", at: "2026-12-30T18:00:00.000Z" },
          { kind: "edit", sender: "not-an-account", targetId: "m1", rev: 1, body: "x", at: "a" },
          { kind: "edit", sender: "0.0.2002", targetId: "m2", rev: Number.MAX_SAFE_INTEGER, body: "x", at: "a" },
          { kind: "edit", sender: "0.0.2002", targetId: "m3", rev: 1.5, body: "x", at: "a" },
          { kind: "edit", sender: "0.0.2002", targetId: "m4", rev: 1, body: 42, at: "a" },
          { kind: "edit", sender: "0.0.2002", targetId: "", rev: 1, body: "x", at: "a" },
          { kind: "other", sender: "0.0.2002", targetId: "m5", at: "a" },
          { kind: "delete", sender: "0.0.2002", targetId: "m6", at: "a", receivedAt: "yesterday" },
          "garbage",
          null,
        ],
        "0.0.4004": "not-a-list",
      }),
    );
    const store = readPendingControls(A);
    expect(Object.keys(store)).toEqual(["0.0.3003"]);
    expect(store["0.0.3003"]?.map((item) => item.targetId)).toEqual(["ok"]);
    // Storage was rewritten without the malformed entries.
    expect(localStorage.getItem(pendingControlsStorageKey(A))).not.toContain("not-an-account");

    localStorage.setItem(pendingControlsStorageKey(A), "[1,2,3]");
    expect(readPendingControls(A)).toEqual({});
  });
});

// ---------------------------------------------------------------- C3

describe("C3: message target ids cannot collide across senders", () => {
  it("ignores payload ids with the reserved ts: prefix or that collide with another sender", () => {
    const existing: ChatBubble[] = [
      { id: "shared", from: "0.0.2002", text: "bob", consensusTimestamp: "10.1" },
      { from: "0.0.3003", text: "carol", consensusTimestamp: "10.2" },
    ];
    expect(acceptPayloadMessageId(existing, "ts:10.2", "0.0.2002", "10.3")).toBeUndefined();
    expect(acceptPayloadMessageId(existing, "shared", "0.0.3003", "10.3")).toBeUndefined();
    expect(acceptPayloadMessageId(existing, "shared", "0.0.2002", "10.1")).toBe("shared");
    expect(acceptPayloadMessageId(existing, "fresh", "0.0.3003", "10.3")).toBe("fresh");
  });

  it("matches controls on sender plus id, including legacy ts: targets", () => {
    const bubbles: ChatBubble[] = [
      { id: "dup", from: "0.0.3003", text: "carol dup", consensusTimestamp: "20.1" },
      { id: "dup", from: "0.0.2002", text: "bob dup", consensusTimestamp: "20.2" },
      { from: "0.0.2002", text: "bob legacy", consensusTimestamp: "20.3" },
    ];
    const bobEdit = applyEditToBubbles(
      bubbles,
      { targetId: "dup", rev: 1, body: "bob edited", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.2002",
    );
    expect(bobEdit.status).toBe("applied");
    expect(bobEdit.bubbles[0]?.text).toBe("carol dup");
    expect(bobEdit.bubbles[1]?.text).toBe("bob edited");

    const legacy = applyEditToBubbles(
      bubbles,
      { targetId: "ts:20.3", rev: 1, body: "legacy edited", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.2002",
    );
    expect(legacy.status).toBe("applied");
    expect(legacy.bubbles[2]?.text).toBe("legacy edited");

    // Carol cannot edit or delete Bob's legacy message by naming its ts: key.
    const forgedEdit = applyEditToBubbles(
      bubbles,
      { targetId: "ts:20.3", rev: 1, body: "forged", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.3003",
    );
    expect(forgedEdit.status).toBe("rejected");
    const forgedDelete = applyDeleteToBubbles(
      bubbles,
      { targetId: "20.3", deletedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.3003",
    );
    expect(forgedDelete.status).toBe("rejected");
    expect(forgedDelete.bubbles[2]?.deleted).toBeUndefined();
  });

  it("drops a colliding payload id received over the wire", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const a = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    const b = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await a.ensureReady(alice);
    await b.ensureReady(bob);
    await a.openPeer("0.0.200");
    await b.pollInbox();
    await a.sendText("0.0.200", "alice original", "alice-id");
    const bobView = await b.loadThread("0.0.100");
    const aliceMsg = bobView.find((m) => m.text === "alice original")!;
    expect(aliceMsg.id).toBe("alice-id");

    await b.sendText("0.0.100", "bob spoof", "alice-id");
    await b.sendText("0.0.100", "bob ts spoof", `ts:${aliceMsg.consensusTimestamp}`);
    const aliceView = await a.loadThread("0.0.200");
    expect(aliceView.find((m) => m.text === "bob spoof")?.id).toBeUndefined();
    expect(aliceView.find((m) => m.text === "bob ts spoof")?.id).toBeUndefined();
    expect(aliceView.find((m) => m.text === "alice original")?.id).toBe("alice-id");

    // Alice's own edit still lands on her message.
    await a.editMessage!("0.0.200", aliceMsg && { ...aliceMsg, from: "0.0.100" }, "alice edited");
    const after = await b.loadThread("0.0.100");
    expect(after.find((m) => m.id === "alice-id")?.text).toBe("alice edited");
    expect(after.find((m) => m.text === "bob spoof")?.editRev).toBeUndefined();
  });
});

// ---------------------------------------------------------------- rev cap

describe("rev cap", () => {
  const base: ChatBubble[] = [{ id: "m", from: "0.0.2002", text: "v0", consensusTimestamp: "1.1" }];

  it("rejects rev above 1e6 at decode, including MAX_SAFE_INTEGER and 1e21", () => {
    for (const rev of [Number.MAX_SAFE_INTEGER, 1e21, 1_000_001]) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ v: 1, t: "edit", id: "e", targetId: "m", rev, body: "big", editedAt: "2026-12-30T18:00:00.000Z" }),
      );
      expect(decodeAppMessage(bytes), String(rev)).toBeNull();
      expect(() =>
        encodeEditMessage({ targetId: "m", rev, body: "big", editedAt: "2026-12-30T18:00:00.000Z" }),
      ).toThrow();
      const res = applyEditToBubbles(
        base,
        { targetId: "m", rev, body: "big", editedAt: "2026-12-30T18:00:00.000Z" },
        "0.0.2002",
      );
      expect(res.status).toBe("rejected");
    }
    const ok = new TextEncoder().encode(
      JSON.stringify({ v: 1, t: "edit", id: "e", targetId: "m", rev: 1_000_000, body: "ok", editedAt: "x" }),
    );
    expect(decodeAppMessage(ok)).toMatchObject({ t: "edit", rev: 1_000_000 });
  });

  it("rejects a duplicate rev", () => {
    const first = applyEditToBubbles(
      base,
      { targetId: "m", rev: 1, body: "v1", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.2002",
    );
    expect(first.status).toBe("applied");
    const dup = applyEditToBubbles(
      first.bubbles,
      { targetId: "m", rev: 1, body: "v1 again", editedAt: "2026-12-30T18:02:00.000Z" },
      "0.0.2002",
    );
    expect(dup.status).toBe("rejected");
    expect(dup.bubbles[0]?.text).toBe("v1");
  });
});

// ---------------------------------------------------------------- group path

describe("non-sender controls through loadGroupThread", () => {
  it("ignores a group member's edit/delete aimed at another member's message", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const blobs = createMemoryBlobStore();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const carol = await walletSession("0.0.300", ledger);
    const aliceChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const bobChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    const carolChat = createChatService(ledger.mirror, "0.0.77", sharedStores(), blobs, apiChatOptions(fake));
    await aliceChat.ensureReady(alice);
    await bobChat.ensureReady(bob);
    await carolChat.ensureReady(carol);
    const group = await aliceChat.createGroup("Crew", ["0.0.200", "0.0.300"]);
    await bobChat.pollInbox();
    await carolChat.pollInbox();
    const bobGroup = bobChat.listGroups()[0]!;
    const carolGroup = carolChat.listGroups()[0]!;

    const bobSent = (await bobChat.sendGroupText(bobGroup.id, "bob says hi", "bob-msg")) as ChatBubble;
    await aliceChat.loadGroupThread(group.id);
    await carolChat.loadGroupThread(carolGroup.id);

    // Carol's client refuses to edit Bob's message when told the truth about its sender...
    await expect(
      carolChat.editMessage!(`group:${carolGroup.id}`, { ...bobSent, from: "0.0.200" }, "nope"),
    ).rejects.toThrow();
    // ...so forge the control by claiming the target is Carol's own, keeping Bob's id.
    await carolChat.editMessage!(
      `group:${carolGroup.id}`,
      { id: "bob-msg", from: "0.0.300", text: "bob says hi" },
      "carol forged edit",
    );
    await carolChat.deleteMessageForEveryone!(`group:${carolGroup.id}`, {
      id: "bob-msg",
      from: "0.0.300",
      text: "bob says hi",
    });

    for (const view of [
      await aliceChat.loadGroupThread(group.id),
      await bobChat.loadGroupThread(bobGroup.id),
    ]) {
      const target = view.find((m) => m.id === "bob-msg");
      expect(target?.text).toBe("bob says hi");
      expect(target?.editRev).toBeUndefined();
      expect(target?.deleted).toBeUndefined();
    }

    // Bob can still edit his own message afterwards.
    await bobChat.editMessage!(`group:${bobGroup.id}`, { ...bobSent, from: "0.0.200" }, "bob edited");
    const aliceAfter = await aliceChat.loadGroupThread(group.id);
    expect(aliceAfter.find((m) => m.id === "bob-msg")?.text).toBe("bob edited");
  });
});

// ---------------------------------------------------------------- sessions

describe("multi-account session isolation", () => {
  it("an in-flight refresh for A finishing after switching to B does not write B's slot", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let refreshStarted = false;
    let holdRefresh = true;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/auth/challenge")) {
        return Response.json({ nonce: encodeBase64Url(new Uint8Array(16).fill(3)), text: "gram auth v1" });
      }
      if (url.endsWith("/v1/auth/token")) {
        return Response.json({ access: "access-0", refresh: "refresh-0" });
      }
      if (url.endsWith("/v1/auth/refresh")) {
        refreshStarted = true;
        if (holdRefresh) await gate;
        return Response.json({ access: "access-A-late", refresh: "refresh-A-late" });
      }
      return new Response("not found", { status: 404 });
    };
    const session = createGramApiSession({ baseUrl: "https://gram.test", fetch: fetchImpl });
    await session.authenticate(A, await createDevice(A));

    const pending = session.refresh();
    await vi.waitFor(() => expect(refreshStarted).toBe(true));
    // Switch to B while A's refresh is in flight.
    session.detach();
    holdRefresh = false;
    await session.authenticate(B, await createDevice(B));
    const bTokens = readStoredTokens(B);
    expect(bTokens).not.toBeNull();
    release();
    await expect(pending).rejects.toThrow();

    expect(readStoredTokens(B)).toEqual(bTokens);
    expect(readStoredTokens(B)?.access).not.toBe("access-A-late");
    expect(readStoredTokens(A)?.access).not.toBe("access-A-late");
    expect(session.tokens?.access).not.toBe("access-A-late");
  });

  it("sessionForStoredAccount rejects a reconnected wallet for a different account", async () => {
    const signMessage = vi.fn(async () => ({ signatureMapB64url: "sig" }));
    const other = createMemorySession({ accountId: B, signMessage });
    const connector: WalletConnector = {
      connect: async () => other as WalletSession,
      restore: async () => null,
    };
    const stored = sessionForStoredAccount(
      { accountId: A, network: "mainnet", addedAt: "", lastActiveAt: "" },
      connector,
    );
    expect(stored.accountId).toBe(A);
    await expect(stored.signMessage("challenge")).rejects.toThrow(/does not match/);
    expect(signMessage).not.toHaveBeenCalled();
    await expect(stored.executeTransaction(new Uint8Array([1]))).rejects.toThrow(/does not match/);
  });
});

// ---------------------------------------------------------------- delete for me

describe("delete for me", () => {
  it("survives reload and resync", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const bob = await walletSession("0.0.200", ledger);
    const storesA = sharedStores();
    const a = createChatService(ledger.mirror, "0.0.77", storesA, undefined, apiChatOptions(fake));
    const b = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await a.ensureReady(alice);
    await b.ensureReady(bob);
    await a.openPeer("0.0.200");
    await b.pollInbox();
    await b.sendText("0.0.100", "keep me secret", "bob-1");
    await b.sendText("0.0.100", "still visible", "bob-2");
    const loaded = await a.loadThread("0.0.200");
    const target = loaded.find((m) => m.id === "bob-1")!;
    expect(target).toBeTruthy();
    a.deleteMessageForMe!("0.0.200", target);
    const now = await a.loadThread("0.0.200");
    expect(now.find((m) => m.id === "bob-1")?.deleted).toBe(true);

    // Reload: a fresh chat service over the same device stores.
    a.disconnect();
    const reloaded = createChatService(ledger.mirror, "0.0.77", storesA, undefined, apiChatOptions(fake));
    await reloaded.ensureReady(alice);
    await reloaded.openPeer("0.0.200");
    const afterReload = await reloaded.loadThread("0.0.200");
    const hidden = afterReload.find((m) => m.id === "bob-1");
    expect(hidden?.deleted).toBe(true);
    expect(hidden?.deletedScope).toBe("me");
    expect(hidden?.text).toBeUndefined();
    expect(afterReload.find((m) => m.id === "bob-2")?.text).toBe("still visible");
    expect(JSON.stringify(afterReload)).not.toContain("keep me secret");

    // Resync after Bob edits the message he sent: it stays deleted for Alice.
    await b.loadThread("0.0.100");
    const bobOwn = (await b.loadThread("0.0.100")).find((m) => m.id === "bob-1")!;
    await b.editMessage!("0.0.100", { ...bobOwn, from: "0.0.200" }, "bob edited it");
    const resynced = await reloaded.loadThread("0.0.200");
    const stillHidden = resynced.find((m) => m.id === "bob-1");
    expect(stillHidden?.deleted).toBe(true);
    expect(stillHidden?.text).toBeUndefined();
    expect(JSON.stringify(resynced)).not.toContain("bob edited it");
  });
});
