/** WalletConnect storage prefix used only by /embed. The full app keeps the default prefix. */
export const EMBED_WC_STORAGE_PREFIX = "gram-embed";

type GramStorageGlobal = typeof globalThis & {
  __gramWalletConnectStoragePrefix?: string;
};

export function useEmbedWalletConnectStorage(): void {
  (globalThis as GramStorageGlobal).__gramWalletConnectStoragePrefix = EMBED_WC_STORAGE_PREFIX;
}

export function embedStorageKeyLooksIsolated(key: string): boolean {
  return key.includes(EMBED_WC_STORAGE_PREFIX);
}

/**
 * WalletConnect stores records as `wc@<version>:<name>` and, when a custom
 * prefix is set, `wc@<version>:<name>:<prefix>//...`.
 */
export function embedWalletConnectStorageKey(name: string): string {
  return `wc@2:${name}:${EMBED_WC_STORAGE_PREFIX}//`;
}

/** True when a WalletConnect key belongs to the full app's default namespace. */
export function isDefaultAppWalletConnectKey(key: string): boolean {
  return key.startsWith("wc@2:") && !key.includes(`:${EMBED_WC_STORAGE_PREFIX}`);
}

export async function clearEmbedWalletConnectStorage(): Promise<void> {
  try {
    const databases = await indexedDB.databases?.();
    if (!databases) return;
    for (const info of databases) {
      const name = info.name;
      if (!name) continue;
      if (!name.toLowerCase().includes("wallet_connect") && !name.toLowerCase().includes("wc"))
        continue;
      await clearPrefixedKeys(name);
    }
  } catch {
    // Storage may be unavailable in a framed WebView.
  }
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.includes(EMBED_WC_STORAGE_PREFIX)) localStorage.removeItem(key);
    }
  } catch {
    // ignore
  }
}

function clearPrefixedKeys(databaseName: string): Promise<void> {
  return new Promise((resolve) => {
    const open = indexedDB.open(databaseName);
    open.onerror = () => resolve();
    open.onsuccess = () => {
      const db = open.result;
      const stores = Array.from(db.objectStoreNames);
      if (stores.length === 0) {
        db.close();
        resolve();
        return;
      }
      const tx = db.transaction(stores, "readwrite");
      for (const storeName of stores) {
        const store = tx.objectStore(storeName);
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return;
          if (String(cursor.key).includes(EMBED_WC_STORAGE_PREFIX)) cursor.delete();
          cursor.continue();
        };
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    };
  });
}
