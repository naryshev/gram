import { afterEach, describe, expect, it, vi } from "vitest";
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
                getAllKeys() {
                  return makeRequest(() => [...map.keys()]);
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

  it("still clears session tokens, wipes stores, and deletes the database when localStorage.clear throws", async () => {
    const mock = installMockIndexedDb();
    const store = indexedDbKeyStore("ns-ls-throws");
    await store.put("secret", new Uint8Array([1]));
    sessionStorage.setItem("gram-api-tokens:acct", "token");
    localStorage.setItem("gram-pref", "1");
    const failure = new Error("localStorage SecurityError");
    const spy = vi.spyOn(Storage.prototype, "clear").mockImplementation(function (this: Storage) {
      if (this === localStorage) throw failure;
    });
    try {
      await expect(clearGramLocalData()).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }
    expect(sessionStorage.getItem("gram-api-tokens:acct")).toBeNull();
    expect(mock.deleteCalls).toBe(1);
    expect(mock.deleted).toBe(true);
    expect(mock.handles.every((h) => h.closed)).toBe(true);
  });

  it("still deletes the database and rethrows the first error when clearing object stores fails", async () => {
    const mock = installMockIndexedDb();
    const store = indexedDbKeyStore("ns-open-fails");
    await store.put("secret", new Uint8Array([2]));
    localStorage.setItem("gram-pref", "1");
    sessionStorage.setItem("gram-api-tokens:acct", "token");
    // Force the tracked handle closed and make the next open fail.
    for (const h of mock.handles) h.onversionchange?.(new Event("versionchange"));
    const failure = new Error("IndexedDB open failed");
    const realOpen = indexedDB.open.bind(indexedDB);
    const openSpy = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw failure;
    });
    try {
      await expect(clearGramLocalData()).rejects.toBe(failure);
    } finally {
      openSpy.mockRestore();
      void realOpen;
    }
    expect(localStorage.getItem("gram-pref")).toBeNull();
    expect(sessionStorage.getItem("gram-api-tokens:acct")).toBeNull();
    expect(mock.deleteCalls).toBe(1);
    expect(mock.deleted).toBe(true);
  });

  it("rethrows the first error when several cleanup steps fail", async () => {
    const mock = installMockIndexedDb({ deleteMode: "permanently-blocked" });
    const store = indexedDbKeyStore("ns-multi");
    await store.put("secret", new Uint8Array([3]));
    const first = new Error("localStorage first failure");
    const spy = vi.spyOn(Storage.prototype, "clear").mockImplementation(function (this: Storage) {
      if (this === localStorage) throw first;
    });
    try {
      await expect(clearGramLocalData({ blockedTimeoutMs: 20 })).rejects.toBe(first);
    } finally {
      spy.mockRestore();
    }
    expect(mock.deleteCalls).toBe(1);
    expect(mock.stores.get("bytes")?.size).toBe(0);
  });
  it("replaces a device record only when the stored bytes still match and clears old conversations on reset", async () => {
    const mock = installMockIndexedDb();
    const first = indexedDbKeyStore("0.0.100:device");
    const second = indexedDbKeyStore("0.0.100:device");
    await first.put("device-secret", new Uint8Array([1, 2, 3]));
    const expected = await first.readRawBytes!("device-secret");

    await expect(
      first.compareAndSwapBytes!("device-secret", expected, new Uint8Array([4, 5, 6])),
    ).resolves.toBe(true);
    const wrapping = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await expect(
      second.compareAndSwapBytes!("device-secret", expected, new Uint8Array([7, 8, 9]), {
        key: "mls-wrap-key",
        value: wrapping,
      }),
    ).resolves.toBe(false);
    expect(await first.get("device-secret")).toEqual(new Uint8Array([4, 5, 6]));
    expect(await first.getKey("mls-wrap-key")).toBeUndefined();

    mock.stores.get("bytes")!.set("0.0.100:device:device-secret", "corrupt");
    expect(await first.readRawBytes!("device-secret")).toBe("corrupt");
    await expect(
      first.compareAndSwapBytes!("device-secret", undefined, new Uint8Array([1])),
    ).resolves.toBe(false);
    await expect(
      first.compareAndSwapBytes!("device-secret", "corrupt", new Uint8Array([2]), {
        key: "mls-wrap-key",
        value: wrapping,
      }),
    ).resolves.toBe(true);
    expect(await first.get("device-secret")).toEqual(new Uint8Array([2]));
    expect(await first.getKey("mls-wrap-key")).toBe(wrapping);


    const { saveDevice, readDeviceRecord, createDevice } = await import("../src/lib/device-keys.js");
    const device = indexedDbKeyStore("0.0.100:device");
    await device.put("device-secret", new Uint8Array([1, 2, 3]));
    const bytes = mock.stores.get("bytes")!;
    const keys = mock.stores.get("keys")!;
    for (const name of ["bytes", "keys"]) {
      const map = mock.stores.get(name)!;
      const key = name === "bytes" ? "mls-state" : "mls-wrap-key";
      map.set("0.0.100:0.0.800:" + key, new Uint8Array([1]));
      map.set("0.0.100:self:0.0.100:" + key, new Uint8Array([2]));
      map.set("0.0.200:0.0.800:" + key, new Uint8Array([3]));
      map.set("0.0.1000:0.0.800:" + key, new Uint8Array([4]));
    }
    const generation = new Uint8Array([9, 9, 9]);
    const openFresh = await createDevice("0.0.100");
    await expect(
      saveDevice(device, openFresh, {
        replace: true,
        repairWrappingKey: true,
        expected: { value: new Uint8Array([0]) },
        clearConversations: { accountId: "0.0.100", generation },
      }),
    ).rejects.toThrow(/stored device changed/);
    expect(await indexedDbKeyStore("0.0.100:0.0.800").get("mls-state")).toEqual(new Uint8Array([1]));
    expect(await device.readConversationReset!()).toBeUndefined();
    expect(keys.has("0.0.100:0.0.800:mls-wrap-key")).toBe(true);

    await saveDevice(device, openFresh, {
      replace: true,
      repairWrappingKey: true,
      expected: { value: await readDeviceRecord(device) },
      clearConversations: { accountId: "0.0.100", generation },
    });
    expect(bytes.has("0.0.100:0.0.800:mls-state")).toBe(false);
    expect(bytes.has("0.0.100:self:0.0.100:mls-state")).toBe(false);
    expect(keys.has("0.0.100:0.0.800:mls-wrap-key")).toBe(false);
    expect(keys.has("0.0.100:self:0.0.100:mls-wrap-key")).toBe(false);
    expect(keys.has("0.0.100:device:mls-wrap-key")).toBe(true);
    expect(bytes.get("0.0.200:0.0.800:mls-state")).toEqual(new Uint8Array([3]));
    expect(bytes.get("0.0.1000:0.0.800:mls-state")).toEqual(new Uint8Array([4]));
    expect(keys.has("0.0.200:0.0.800:mls-wrap-key")).toBe(true);
    expect(await device.readConversationReset!()).toEqual(generation);

    const conversation = indexedDbKeyStore("0.0.100:0.0.800");
    await expect(conversation.putConversationBytes!("mls-state", new Uint8Array([5]), undefined)).resolves.toBe(false);
    expect(await conversation.get("mls-state")).toBeUndefined();
    await expect(conversation.putConversationBytes!("mls-state", new Uint8Array([6]), generation)).resolves.toBe(true);
    expect(await conversation.get("mls-state")).toEqual(new Uint8Array([6]));
  });

});
