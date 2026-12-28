import { afterEach, describe, expect, it } from "vitest";
import { clearGramLocalData, indexedDbKeyStore } from "../src/lib/keystore-idb.js";

interface MockHandle {
  closed: boolean;
  onversionchange: ((ev: Event) => void) | null;
  onclose: ((ev: Event) => void) | null;
  close(): void;
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string): void;
  transaction(names: string | string[], mode?: IDBTransactionMode): IDBTransaction;
}

function installMockIndexedDb(options?: {
  deleteMode?: "succeed" | "permanently-blocked" | "transient-blocked";
}) {
  const stores = new Map<string, Map<string, unknown>>();
  const handles: MockHandle[] = [];
  let openCalls = 0;
  let deleteCalls = 0;
  let deleted = false;
  const deleteMode = options?.deleteMode ?? "succeed";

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
    open(_name: string, _version?: number) {
      openCalls += 1;
      const req = {
        result: undefined as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      };
      const handle: MockHandle = {
        closed: false,
        onversionchange: null,
        onclose: null,
        close() {
          if (this.closed) return;
          this.closed = true;
          this.onclose?.(new Event("close"));
        },
        objectStoreNames: {
          contains(name: string) {
            return stores.has(name);
          },
        },
        createObjectStore(name: string) {
          if (!stores.has(name)) stores.set(name, new Map());
        },
        transaction(names: string | string[]) {
          if (handle.closed) throw new Error("Database handle is closed");
          const list = Array.isArray(names) ? names : [names];
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
            onabort: null as ((ev: Event) => void) | null,
            objectStore(name: string) {
              if (!list.includes(name) || !stores.has(name)) {
                throw new Error(`Store ${name} not found`);
              }
              const map = stores.get(name)!;
              return {
                get(key: string) {
                  return makeRequest(() => map.get(key));
                },
                put(value: unknown, key: string) {
                  return makeRequest(() => {
                    map.set(key, value);
                    return key;
                  });
                },
                add(value: unknown, key: string) {
                  return makeRequest(() => {
                    if (map.has(key)) throw new Error("ConstraintError");
                    map.set(key, value);
                    return key;
                  });
                },
                delete(key: string) {
                  return makeRequest(() => {
                    map.delete(key);
                    return undefined;
                  });
                },
                clear() {
                  return makeRequest(() => {
                    map.clear();
                    return undefined;
                  });
                },
              };
            },
          };
          queueMicrotask(() => {
            queueMicrotask(() => {
              tx.oncomplete?.(new Event("complete"));
            });
          });
          return tx as unknown as IDBTransaction;
        },
      };
      handles.push(handle);
      req.result = handle as unknown as IDBDatabase;
      queueMicrotask(() => {
        if (stores.size === 0) {
          req.onupgradeneeded?.(new Event("upgradeneeded"));
        }
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
    deleteDatabase(_name: string) {
      deleteCalls += 1;
      const req = {
        result: undefined,
        error: null as DOMException | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        const anyOpen = handles.some((h) => !h.closed);
        if (anyOpen || deleteMode === "permanently-blocked") {
          req.onblocked?.(new Event("blocked"));
          return;
        }
        if (deleteMode === "transient-blocked") {
          req.onblocked?.(new Event("blocked"));
          setTimeout(() => {
            stores.clear();
            deleted = true;
            req.onsuccess?.(new Event("success"));
          }, 15);
          return;
        }
        stores.clear();
        deleted = true;
        req.onsuccess?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    value: fakeIdb,
    configurable: true,
    writable: true,
  });

  return {
    stores,
    handles,
    get openCalls() {
      return openCalls;
    },
    get deleteCalls() {
      return deleteCalls;
    },
    get deleted() {
      return deleted;
    },
  };
}

const originalIndexedDbDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

afterEach(() => {
  if (originalIndexedDbDescriptor) {
    Object.defineProperty(globalThis, "indexedDB", originalIndexedDbDescriptor);
  } else {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
});

describe("IndexedDB key store", () => {
  it("stores bytes and a non-extractable wrapping key", async () => {
    const store = indexedDbKeyStore(`test-${crypto.randomUUID()}`);
    await store.put("mls-state", new Uint8Array([1, 2, 3]));
    await expect(store.get("mls-state")).resolves.toEqual(new Uint8Array([1, 2, 3]));
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await expect(store.putKey("mls-wrap-key", key)).resolves.toBe(true);
    await expect(store.putKey("mls-wrap-key", key)).resolves.toBe(false);
    const stored = await store.getKey("mls-wrap-key");
    expect(stored?.extractable).toBe(false);
  });

  it("reuses a single IndexedDB handle and clears stores + closes handles on clearGramLocalData", async () => {
    const mock = installMockIndexedDb();
    const store = indexedDbKeyStore("ns-a");
    await store.put("mls-state", new Uint8Array([9, 8, 7]));
    await expect(store.get("mls-state")).resolves.toEqual(new Uint8Array([9, 8, 7]));
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await expect(store.putKey("mls-wrap-key", key)).resolves.toBe(true);
    expect(mock.openCalls).toBe(1);
    expect(mock.handles).toHaveLength(1);
    expect(mock.handles[0]?.closed).toBe(false);
    expect(mock.stores.get("bytes")?.size).toBe(1);
    expect(mock.stores.get("keys")?.size).toBe(1);

    await clearGramLocalData();

    expect(mock.handles[0]?.closed).toBe(true);
    expect(mock.deleteCalls).toBe(1);
    expect(mock.deleted).toBe(true);
  });

  it("closes handle on versionchange so another tab can delete or upgrade the database", async () => {
    const mock = installMockIndexedDb();
    const store = indexedDbKeyStore("ns-vc");
    await store.put("k", new Uint8Array([1]));
    expect(mock.openCalls).toBe(1);
    const firstHandle = mock.handles[0]!;
    expect(firstHandle.closed).toBe(false);

    firstHandle.onversionchange?.(new Event("versionchange"));
    expect(firstHandle.closed).toBe(true);

    // Subsequent operation transparently opens a fresh handle
    await expect(store.get("k")).resolves.toEqual(new Uint8Array([1]));
    expect(mock.openCalls).toBe(2);

    await clearGramLocalData();
    expect(mock.handles.every((h) => h.closed)).toBe(true);
  });

  it("wipes object stores and rejects instead of silently succeeding when deleteDatabase stays blocked", async () => {
    const mock = installMockIndexedDb({ deleteMode: "permanently-blocked" });
    const store = indexedDbKeyStore("ns-blocked");
    await store.put("secret-bytes", new Uint8Array([42]));
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await store.putKey("wrap-key", key);
    expect(mock.stores.get("bytes")?.size).toBe(1);
    expect(mock.stores.get("keys")?.size).toBe(1);

    await expect(clearGramLocalData({ blockedTimeoutMs: 30 })).rejects.toThrow(/blocked/i);
    // Even though deleteDatabase remained blocked by another connection, both stores were wiped and our handle was closed
    expect(mock.handles.every((h) => h.closed)).toBe(true);
    expect(mock.stores.get("bytes")?.size).toBe(0);
    expect(mock.stores.get("keys")?.size).toBe(0);
  });

  it("succeeds when a transient onblocked event resolves to onsuccess", async () => {
    const mock = installMockIndexedDb({ deleteMode: "transient-blocked" });
    const store = indexedDbKeyStore("ns-transient");
    await store.put("k", new Uint8Array([5]));

    await expect(clearGramLocalData({ blockedTimeoutMs: 500 })).resolves.toBeUndefined();
    expect(mock.deleted).toBe(true);
    expect(mock.handles.every((h) => h.closed)).toBe(true);
  });
});
