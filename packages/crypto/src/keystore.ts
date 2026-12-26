import type { ClientState } from "ts-mls";
import { decodeState, encodeState } from "./mls-spike.js";

/** §11.3, plus additive CryptoKey slots. Production stores both in IndexedDB. */
export interface KeyStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  del(key: string): Promise<void>;
  getKey(key: string): Promise<CryptoKey | undefined>;
  /**
   * IndexedDB `add`: store `value` only when `key` is absent.
   * Returns false when another writer won; the caller re-reads.
   */
  putKey(key: string, value: CryptoKey): Promise<boolean>;
}

const WRAP_KEY = "mls-wrap-key";
const STATE_KEY = "mls-state";
const VERSION = 0x01;
const AAD_TEXT = new TextEncoder().encode("gram/mls-state/v1");
/** Version byte, then UTF-8 `gram/mls-state/v1`. */
const AAD = new Uint8Array(1 + AAD_TEXT.length);
AAD[0] = VERSION;
AAD.set(AAD_TEXT, 1);

const inflight = new WeakMap<KeyStore, Promise<CryptoKey>>();

export function memoryKeyStore(): KeyStore {
  const bytes = new Map<string, Uint8Array>();
  const keys = new Map<string, CryptoKey>();
  return {
    async get(key) {
      const value = bytes.get(key);
      return value ? new Uint8Array(value) : undefined;
    },
    async put(key, value) {
      bytes.set(key, new Uint8Array(value));
    },
    async del(key) {
      bytes.delete(key);
      keys.delete(key);
    },
    async getKey(key) {
      return keys.get(key);
    },
    async putKey(key, value) {
      if (keys.has(key)) return false;
      keys.set(key, value);
      return true;
    },
  };
}

/**
 * AES-256-GCM wrap. The CryptoKey is non-extractable and lives in the store.
 * Wire form is `version ‖ iv[12] ‖ ciphertext`. AAD is that version byte
 * followed by UTF-8 `gram/mls-state/v1`.
 *
 * `encodeState` returns a buffer nothing else aliases, so `raw.fill(0)` is
 * required. `decodeState` is different: ts-mls keeps views into that buffer
 * (`signaturePrivateKey` and the private path), and a later ClientState shares
 * those views. Do not zero or copy the `decodeState` buffer.
 */
export async function exportWrappedState(store: KeyStore, state: ClientState): Promise<Uint8Array> {
  const raw = encodeState(state);
  const plain = bufferOf(raw);
  try {
    const key = await wrappingKey(store);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: bufferOf(iv), additionalData: bufferOf(AAD) },
        key,
        plain,
      ),
    );
    const wrapped = new Uint8Array(1 + iv.length + cipher.length);
    wrapped[0] = VERSION;
    wrapped.set(iv, 1);
    wrapped.set(cipher, 1 + iv.length);
    await store.put(STATE_KEY, wrapped);
    return wrapped;
  } finally {
    new Uint8Array(plain).fill(0);
    raw.fill(0);
  }
}

/**
 * Read-only. Does not create a wrapping key.
 * Returned ClientState holds private keys. Never log, copy, or persist it unwrapped.
 */
export async function importWrappedState(store: KeyStore): Promise<ClientState> {
  const key = await store.getKey(WRAP_KEY);
  if (!key) throw new Error("wrapping key missing");
  const wrapped = await store.get(STATE_KEY);
  if (!wrapped || wrapped[0] !== VERSION || wrapped.length <= 1 + 12) {
    throw new Error("wrapped mls state is missing or has a bad version");
  }
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bufferOf(wrapped.subarray(1, 13)),
        additionalData: bufferOf(AAD),
      },
      key,
      bufferOf(wrapped.subarray(13)),
    ),
  );
  const owned = new Uint8Array(plain);
  plain.fill(0);
  return decodeState(owned);
}

async function wrappingKey(store: KeyStore): Promise<CryptoKey> {
  const existing = await store.getKey(WRAP_KEY);
  if (existing) return existing;
  const pending = inflight.get(store);
  if (pending) return pending;
  const created = (async () => {
    const again = await store.getKey(WRAP_KEY);
    if (again) return again;
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const won = await store.putKey(WRAP_KEY, key);
    if (won) return key;
    const winner = await store.getKey(WRAP_KEY);
    if (!winner) throw new Error("wrapping key missing");
    return winner;
  })();
  inflight.set(store, created);
  try {
    return await created;
  } finally {
    inflight.delete(store);
  }
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
