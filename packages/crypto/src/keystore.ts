import { decodeState, encodeState } from "./mls-spike.js";
import type { ClientState } from "ts-mls";

/** §11.3. Production stores this in IndexedDB. The spike uses memory. */
export interface KeyStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, value: Uint8Array): Promise<void>;
  del(key: string): Promise<void>;
}

const WRAP_KEY = "wrap-key";
const STATE_KEY = "mls-state";

export function memoryKeyStore(): KeyStore {
  const map = new Map<string, Uint8Array>();
  return {
    async get(key) {
      const value = map.get(key);
      return value ? new Uint8Array(value) : undefined;
    },
    async put(key, value) {
      map.set(key, new Uint8Array(value));
    },
    async del(key) {
      map.delete(key);
    },
  };
}

/**
 * AES-256-GCM wrap of the MLS client state. The raw key bytes live in the
 * KeyStore; the CryptoKey imported from them is non-extractable. The returned
 * bytes are `iv ‖ ciphertext`, also stored under `mls-state`.
 */
export async function exportWrappedState(store: KeyStore, state: ClientState): Promise<Uint8Array> {
  const raw = encodeState(state);
  const key = await wrappingKey(store);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: bufferOf(iv) }, key, bufferOf(raw)),
  );
  const wrapped = new Uint8Array(iv.length + cipher.length);
  wrapped.set(iv, 0);
  wrapped.set(cipher, iv.length);
  await store.put(STATE_KEY, wrapped);
  return wrapped;
}

/** Read the wrapped state back. A second call with the same store is a reload. */
export async function importWrappedState(store: KeyStore): Promise<ClientState> {
  const wrapped = await store.get(STATE_KEY);
  if (!wrapped || wrapped.length <= 12) throw new Error("no wrapped mls state");
  const key = await wrappingKey(store);
  const raw = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bufferOf(wrapped.subarray(0, 12)) },
      key,
      bufferOf(wrapped.subarray(12)),
    ),
  );
  return decodeState(raw);
}

async function wrappingKey(store: KeyStore): Promise<CryptoKey> {
  const existing = await store.get(WRAP_KEY);
  const raw = existing ?? crypto.getRandomValues(new Uint8Array(32));
  if (!existing) await store.put(WRAP_KEY, raw);
  return crypto.subtle.importKey("raw", bufferOf(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
