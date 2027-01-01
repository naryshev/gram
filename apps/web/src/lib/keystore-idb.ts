import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { sameDeviceBytes } from "./device-sync.js";

const DB_NAME = "gram-keystore";
const BYTE_STORE = "bytes";
const KEY_STORE = "keys";
const DEFAULT_DELETE_BLOCKED_TIMEOUT_MS = 1500;

let dbPromise: Promise<IDBDatabase> | null = null;
let openGeneration = 0;
const openHandles = new Set<IDBDatabase>();

function dropHandle(db: IDBDatabase, promiseRef: Promise<IDBDatabase> | null): void {
  openHandles.delete(db);
  if (promiseRef && dbPromise === promiseRef) {
    dbPromise = null;
  }
}

function trackHandle(db: IDBDatabase, promiseRef: Promise<IDBDatabase>): IDBDatabase {
  openHandles.add(db);
  db.onversionchange = () => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    dropHandle(db, promiseRef);
  };
  db.onclose = () => {
    dropHandle(db, promiseRef);
  };
  return db;
}

function closeAllHandles(): void {
  openGeneration += 1;
  dbPromise = null;
  for (const db of openHandles) {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  }
  openHandles.clear();
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const generation = openGeneration;
  const pending: Promise<IDBDatabase> = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BYTE_STORE)) db.createObjectStore(BYTE_STORE);
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      if (generation !== openGeneration) {
        try {
          db.close();
        } catch {
          // Already closed.
        }
        reject(new Error("IndexedDB connection was closed while opening"));
        return;
      }
      resolve(trackHandle(db, pending));
    };
    request.onerror = () => {
      if (dbPromise === pending) dbPromise = null;
      reject(request.error ?? new Error("IndexedDB open failed"));
    };
    request.onblocked = () => {
      if (dbPromise === pending) dbPromise = null;
      reject(new Error("IndexedDB open blocked"));
    };
  });
  dbPromise = pending;
  return pending;
}

function requestOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function clearObjectStores(): Promise<void> {
  const db = await openDb();
  const stores = [BYTE_STORE, KEY_STORE].filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) return;
  const tx = db.transaction(stores, "readwrite");
  const done = transactionDone(tx);
  await Promise.all(stores.map((name) => requestOf(tx.objectStore(name).clear())));
  await done;
}

/** Extra IndexedDB operations used to preserve an existing device identity. */
export interface DeviceKeyStore extends KeyStore {
  hasBytes?(key: string): Promise<boolean>;
  addBytes?(key: string, value: Uint8Array): Promise<boolean>;
  readRawBytes?(key: string): Promise<unknown>;
  compareAndSwapBytes?(
    key: string,
    expected: unknown,
    value: Uint8Array,
    wrapping?: { key: string; value: CryptoKey },
    clearConversations?: { accountId: string; generation: Uint8Array },
  ): Promise<boolean>;
  readConversationReset?(): Promise<unknown>;
  putConversationBytes?(key: string, value: Uint8Array, generation: unknown): Promise<boolean>;
  putConversationKey?(key: string, value: CryptoKey, generation: unknown): Promise<boolean>;
}

const conversationResetKey = (namespace: string) =>
  namespace.split(":")[0] + ":device:reset-generation";

/** IndexedDB KeyStore. CryptoKeys stay non-extractable structured clones. */
export function indexedDbKeyStore(namespace: string): DeviceKeyStore {
  if (typeof indexedDB === "undefined") return memoryKeyStore();
  const prefix = `${namespace}:`;
  return {
    async get(key) {
      const db = await openDb();
      const value = await requestOf(db.transaction(BYTE_STORE).objectStore(BYTE_STORE).get(prefix + key));
      return value instanceof Uint8Array ? new Uint8Array(value) : undefined;
    },
    async put(key, value) {
      const db = await openDb();
      await requestOf(
        db.transaction(BYTE_STORE, "readwrite").objectStore(BYTE_STORE).put(new Uint8Array(value), prefix + key),
      );
    },
    async hasBytes(key) {
      const db = await openDb();
      const count = await requestOf(db.transaction(BYTE_STORE).objectStore(BYTE_STORE).count(prefix + key));
      return count > 0;
    },
    async addBytes(key, value) {
      const db = await openDb();
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction(BYTE_STORE, "readwrite");
        const store = tx.objectStore(BYTE_STORE);
        let inserted = false;
        const existing = store.count(prefix + key);
        existing.onsuccess = () => {
          if (existing.result === 0) {
            store.add(new Uint8Array(value), prefix + key);
            inserted = true;
          }
        };
        tx.oncomplete = () => resolve(inserted);
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    },
    async readRawBytes(key) {
      const db = await openDb();
      return requestOf(db.transaction(BYTE_STORE).objectStore(BYTE_STORE).get(prefix + key));
    },
    async compareAndSwapBytes(key, expected, value, wrapping, clearConversations) {
      const db = await openDb();
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction(
          wrapping || clearConversations ? [BYTE_STORE, KEY_STORE] : BYTE_STORE,
          "readwrite",
        );
        const store = tx.objectStore(BYTE_STORE);
        let swapped = false;
        const current = store.get(prefix + key);
        current.onsuccess = () => {
          if (sameDeviceBytes(current.result, expected)) {
            store.put(new Uint8Array(value), prefix + key);
            if (wrapping) tx.objectStore(KEY_STORE).put(wrapping.value, prefix + wrapping.key);
            if (clearConversations) {
              const accountPrefix = clearConversations.accountId + ":";
              const devicePrefix = accountPrefix + "device:";
              store.put(new Uint8Array(clearConversations.generation), devicePrefix + "reset-generation");
              // Delete the old conversations in the same transaction as the device replacement.
              for (const name of [BYTE_STORE, KEY_STORE]) {
                const objectStore = tx.objectStore(name);
                const keys = objectStore.getAllKeys();
                keys.onsuccess = () => {
                  for (const item of keys.result) {
                    if (
                      typeof item === "string" &&
                      item.startsWith(accountPrefix) &&
                      !item.startsWith(devicePrefix) &&
                      (item.endsWith(":mls-state") || item.endsWith(":mls-wrap-key"))
                    ) {
                      objectStore.delete(item);
                    }
                  }
                };
              }
            }
            swapped = true;
          }
        };
        tx.oncomplete = () => resolve(swapped);
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    },
    async readConversationReset() {
      const db = await openDb();
      return requestOf(
        db.transaction(BYTE_STORE).objectStore(BYTE_STORE).get(conversationResetKey(namespace)),
      );
    },
    async putConversationBytes(key, value, generation) {
      const db = await openDb();
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction(BYTE_STORE, "readwrite");
        const bytes = tx.objectStore(BYTE_STORE);
        let written = false;
        const current = bytes.get(conversationResetKey(namespace));
        current.onsuccess = () => {
          if (sameDeviceBytes(current.result, generation)) {
            bytes.put(new Uint8Array(value), prefix + key);
            written = true;
          }
        };
        tx.oncomplete = () => resolve(written);
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    },
    async putConversationKey(key, value, generation) {
      const db = await openDb();
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction([BYTE_STORE, KEY_STORE], "readwrite");
        const keys = tx.objectStore(KEY_STORE);
        let written = false;
        const current = tx.objectStore(BYTE_STORE).get(conversationResetKey(namespace));
        current.onsuccess = () => {
          if (!sameDeviceBytes(current.result, generation)) return;
          const existing = keys.get(prefix + key);
          existing.onsuccess = () => {
            if (!existing.result) {
              keys.add(value, prefix + key);
              written = true;
            }
          };
        };
        tx.oncomplete = () => resolve(written);
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      });
    },
    async del(key) {
      const db = await openDb();
      const tx = db.transaction([BYTE_STORE, KEY_STORE], "readwrite");
      await Promise.all([
        requestOf(tx.objectStore(BYTE_STORE).delete(prefix + key)),
        requestOf(tx.objectStore(KEY_STORE).delete(prefix + key)),
      ]);
    },
    async getKey(key) {
      const db = await openDb();
      const value = await requestOf(db.transaction(KEY_STORE).objectStore(KEY_STORE).get(prefix + key));
      return value instanceof CryptoKey ? value : undefined;
    },
    async putKey(key, value) {
      const db = await openDb();
      const store = db.transaction(KEY_STORE, "readwrite").objectStore(KEY_STORE);
      const existing = await requestOf(store.get(prefix + key));
      if (existing) return false;
      try {
        await requestOf(store.add(value, prefix + key));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Delete every keystore entry (device secret, wrapping key, MLS state) belonging to
 * one account. Keystore namespaces are `<accountId>:device` and `<accountId>:<topicId>`,
 * stored as `<namespace>:<key>`, so entries for `accountId` start with `<accountId>:`.
 * Other accounts' entries are left untouched.
 */
export async function deleteKeystoreEntriesForAccount(accountId: string): Promise<number> {
  if (typeof indexedDB === "undefined" || !accountId) return 0;
  const prefix = `${accountId}:`;
  const db = await openDb();
  const stores = [BYTE_STORE, KEY_STORE].filter((name) => db.objectStoreNames.contains(name));
  if (stores.length === 0) return 0;
  let removed = 0;
  for (const name of stores) {
    const keys = await requestOf(db.transaction(name).objectStore(name).getAllKeys());
    const mine = keys.filter((key) => typeof key === "string" && key.startsWith(prefix));
    if (mine.length === 0) continue;
    const tx = db.transaction(name, "readwrite");
    const done = transactionDone(tx);
    await Promise.all(mine.map((key) => requestOf(tx.objectStore(name).delete(key))));
    await done;
    removed += mine.length;
  }
  return removed;
}

export function clearGramApiTokens(): void {
  if (typeof sessionStorage === "undefined") return;
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i);
    if (key?.startsWith("gram-api-tokens:")) keys.push(key);
  }
  for (const key of keys) sessionStorage.removeItem(key);
}

export async function clearGramLocalData(options?: { blockedTimeoutMs?: number }): Promise<void> {
  // Every cleanup step is attempted even if an earlier one throws; the first
  // error is rethrown only after all stores and the database deletion ran.
  let firstError: { error: unknown } | null = null;
  const record = (error: unknown) => {
    if (firstError === null) firstError = { error };
  };
  try {
    if (typeof localStorage !== "undefined") localStorage.clear();
  } catch (error) {
    record(error);
  }
  try {
    clearGramApiTokens();
  } catch (error) {
    record(error);
  }
  if (typeof indexedDB !== "undefined") {
    const blockedTimeoutMs = options?.blockedTimeoutMs ?? DEFAULT_DELETE_BLOCKED_TIMEOUT_MS;
    try {
      await clearObjectStores();
    } catch (error) {
      record(error);
    } finally {
      closeAllHandles();
    }
    try {
      await deleteKeystoreDatabase(blockedTimeoutMs);
    } catch (error) {
      record(error);
    }
  }
  if (firstError !== null) throw (firstError as { error: unknown }).error;
}

function deleteKeystoreDatabase(blockedTimeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (blockedTimer !== null) {
        clearTimeout(blockedTimer);
        blockedTimer = null;
      }
      fn();
    };
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.deleteDatabase(DB_NAME);
    } catch (error) {
      reject(error);
      return;
    }
    request.onsuccess = () => finish(resolve);
    request.onerror = () =>
      finish(() => reject(request.error ?? new Error("Could not clear local Gram data")));
    request.onblocked = () => {
      closeAllHandles();
      if (blockedTimer !== null) return;
      blockedTimer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              "Could not delete local Gram keystore: database is blocked by another open connection",
            ),
          ),
        );
      }, blockedTimeoutMs);
    };
  });
}
