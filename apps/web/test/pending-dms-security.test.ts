import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore } from "@gram/crypto";
import {
  PendingDmUpsertRequestSchema,
  PendingDmIdParamsSchema,
  PendingDmSenderParamsSchema,
} from "@gram/api-client";
import { clampPendingSentAt } from "../src/lib/app-message.js";
import { createChatService } from "../src/lib/chat-service.js";
import { indexedDbKeyStore } from "../src/lib/keystore-idb.js";
import { perAccountStorageKeys } from "../src/lib/multi-account.js";
import {
  addPendingFlushedMarker,
  enqueuePendingDmMessage,
  loadPendingDmQueue,
  pendingDmFlushLockName,
  pendingDmFlushedMarkerKey,
  pendingDmStorageKey,
  pendingDmUpsertFailedKey,
  readPendingFlushedMarkers,
  readPendingUpsertFailures,
  resetPendingDmKeyCacheForTests,
  setPendingUpsertFailure,
  withCrossTabLock,
} from "../src/lib/pending-dms.js";

const A = "0.0.4101";
const B = "0.0.4102";
const PEER = "0.0.8888";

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
              if (!list.includes(name) || !stores.has(name)) throw new Error("Store " + name + " not found");
              const map = stores.get(name)!;
              return {
                get: (key: string) => makeRequest(() => map.get(key)),
                getAllKeys: () => makeRequest(() => [...map.keys()]),
                put: (value: unknown, key: string) =>
                  makeRequest(() => {
                    map.set(key, value);
                    return key;
                  }),
                delete: (key: string) =>
                  makeRequest(() => {
                    map.delete(key);
                    return undefined;
                  }),
                add: (value: unknown, key: string) =>
                  makeRequest(() => {
                    if (map.has(key)) throw new Error("ConstraintError");
                    map.set(key, value);
                    return key;
                  }),
              };
            },
          };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.(new Event("complete"))));
          return tx;
        },
      };
      queueMicrotask(() => {
        req.result = handle as unknown as IDBDatabase;
        req.onupgradeneeded?.(new Event("upgradeneeded"));
        req.onsuccess?.(new Event("success"));
      });
      return req;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb, configurable: true, writable: true });
  return { stores };
}

const originalIndexedDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

describe("Pending DM security follow-up", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPendingDmKeyCacheForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalIndexedDb) Object.defineProperty(globalThis, "indexedDB", originalIndexedDb);
    else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    Reflect.deleteProperty(navigator, "locks");
  });

  it("sign-out of one account removes its pending DM queue, key and markers and leaves the other account", async () => {
    const mock = installMockIndexedDb();
    await enqueuePendingDmMessage(A, PEER, "queued by A");
    await enqueuePendingDmMessage(B, PEER, "queued by B");
    addPendingFlushedMarker(A, { id: "rowA", peer: PEER });
    addPendingFlushedMarker(B, { id: "rowB", peer: PEER });
    setPendingUpsertFailure(A, PEER, true);
    setPendingUpsertFailure(B, PEER, true);
    expect([...(mock.stores.get("keys")?.keys() ?? [])].sort()).toEqual([
      "pending-dms:" + A + ":aes-key",
      "pending-dms:" + B + ":aes-key",
    ]);

    const keys = perAccountStorageKeys(A);
    expect(keys).toContain(pendingDmStorageKey(A));
    expect(keys).toContain(pendingDmFlushedMarkerKey(A));
    expect(keys).toContain(pendingDmUpsertFailedKey(A));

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
    await chat.signOutAccount!(A);

    expect(localStorage.getItem(pendingDmStorageKey(A))).toBeNull();
    expect(localStorage.getItem(pendingDmFlushedMarkerKey(A))).toBeNull();
    expect(localStorage.getItem(pendingDmUpsertFailedKey(A))).toBeNull();
    expect([...(mock.stores.get("keys")?.keys() ?? [])]).toEqual(["pending-dms:" + B + ":aes-key"]);

    expect(localStorage.getItem(pendingDmStorageKey(B))).not.toBeNull();
    expect(readPendingFlushedMarkers(B)).toEqual([{ id: "rowB", peer: PEER }]);
    expect(readPendingUpsertFailures(B)).toEqual([PEER]);
    expect((await loadPendingDmQueue(B))[PEER]?.[0]?.text).toBe("queued by B");
  });

  it("fails closed on decrypt failure: keeps the ciphertext and refuses to overwrite it", async () => {
    installMockIndexedDb();
    await enqueuePendingDmMessage(A, PEER, "must survive");
    const before = localStorage.getItem(pendingDmStorageKey(A));
    expect(before).toBeTruthy();

    // Simulate key loss (e.g. keystore cleared) and drop the in-memory cache.
    await indexedDbKeyStore("pending-dms:" + A).del("aes-key");
    resetPendingDmKeyCacheForTests();

    await expect(loadPendingDmQueue(A)).rejects.toThrow(/could not be decrypted/);
    await expect(enqueuePendingDmMessage(A, PEER, "new message")).rejects.toThrow(/could not be decrypted/);
    expect(localStorage.getItem(pendingDmStorageKey(A))).toBe(before);

    // Corrupt envelope is also kept.
    localStorage.setItem(pendingDmStorageKey(A), "{not json");
    await expect(loadPendingDmQueue(A)).rejects.toThrow(/could not be decrypted/);
    expect(localStorage.getItem(pendingDmStorageKey(A))).toBe("{not json");
  });

  it("serializes two tabs flushing the same account and peer through navigator.locks", async () => {
    const held = new Set<string>();
    const requested: string[] = [];
    const queues = new Map<string, Promise<unknown>>();
    const locks = {
      request: (name: string, cb: () => Promise<unknown>) => {
        requested.push(name);
        const prev = queues.get(name) ?? Promise.resolve();
        const next = prev.then(async () => {
          held.add(name);
          try {
            return await cb();
          } finally {
            held.delete(name);
          }
        });
        queues.set(name, next.catch(() => undefined));
        return next;
      },
    };
    Object.defineProperty(navigator, "locks", { value: locks, configurable: true });

    const name = pendingDmFlushLockName(A, PEER);
    expect(name).toBe("gram-pending-dm-flush:" + A + ":" + PEER);
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const tab = (label: string) =>
      withCrossTabLock(name, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        order.push(label);
        active -= 1;
      });
    await Promise.all([tab("tab1"), tab("tab2")]);
    expect(maxActive).toBe(1);
    expect(order).toEqual(["tab1", "tab2"]);
    expect(requested).toEqual([name, name]);

    // Fallback when Web Locks are unavailable.
    Reflect.deleteProperty(navigator, "locks");
    await expect(withCrossTabLock(name, async () => "ran")).resolves.toBe("ran");
  });

  it("keeps per-account markers for a failed /flushed call", () => {
    addPendingFlushedMarker(A, { id: "row1", peer: PEER });
    addPendingFlushedMarker(A, { id: "row1", peer: PEER });
    expect(readPendingFlushedMarkers(A)).toEqual([{ id: "row1", peer: PEER }]);
    expect(readPendingFlushedMarkers(B)).toEqual([]);
  });

  it("rejects unknown fields in pending DM request schemas (.strict)", () => {
    expect(PendingDmUpsertRequestSchema.safeParse({ recipient: PEER, count: 1 }).success).toBe(true);
    expect(
      PendingDmUpsertRequestSchema.safeParse({ recipient: PEER, count: 1, text: "plaintext" }).success,
    ).toBe(false);
    expect(PendingDmIdParamsSchema.safeParse({ id: "abc", extra: 1 }).success).toBe(false);
    expect(PendingDmSenderParamsSchema.safeParse({ sender: PEER, extra: 1 }).success).toBe(false);
    expect(PendingDmSenderParamsSchema.safeParse({ sender: "0xabc" }).success).toBe(false);
  });

  it("validates sentAt as ISO and clamps it to the consensus time window", () => {
    const consensusMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    const consensus = String(consensusMs / 1000) + ".000000001";
    const iso = (ms: number) => new Date(ms).toISOString();

    expect(clampPendingSentAt("yesterday", consensus)).toBeUndefined();
    expect(clampPendingSentAt("2026-12-30", consensus)).toBeUndefined();
    expect(clampPendingSentAt(12345, consensus)).toBeUndefined();
    expect(clampPendingSentAt(undefined, consensus)).toBeUndefined();

    const normal = iso(consensusMs - 60_000);
    expect(clampPendingSentAt(normal, consensus)).toBe(normal);

    // Future sentAt is clamped to consensus time + small skew.
    const future = clampPendingSentAt(iso(consensusMs + 10 * 24 * 3600_000), consensus);
    expect(Date.parse(future!)).toBe(consensusMs + 5 * 60_000);

    // Unreasonably old sentAt is clamped to 30 days before consensus.
    const old = clampPendingSentAt(iso(consensusMs - 400 * 24 * 3600_000), consensus);
    expect(Date.parse(old!)).toBe(consensusMs - 30 * 24 * 3600_000);
  });
});

