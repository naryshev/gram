import { memoryKeyStore, type KeyStore } from "@gram/crypto";

const DB_NAME = "gram-keystore";
const BYTE_STORE = "bytes";
const KEY_STORE = "keys";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BYTE_STORE)) db.createObjectStore(BYTE_STORE);
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  });
}

function requestOf<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

/** IndexedDB KeyStore. CryptoKeys stay non-extractable structured clones. */
export function indexedDbKeyStore(namespace: string): KeyStore {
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

export async function clearGramLocalData(): Promise<void> {
  localStorage.clear();
  try {
    sessionStorage.removeItem("gram-sim-session");
  } catch {
    // sessionStorage can be unavailable in some environments.
  }
  const { clearSimulatedLedgerMemory } = await import("./simulated-ledger.js");
  clearSimulatedLedgerMemory();
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not clear local Gram data"));
    request.onblocked = () => resolve();
  });
}
