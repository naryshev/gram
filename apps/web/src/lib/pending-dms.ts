import { decodeBase64Url, encodeBase64Url, type AccountId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import type { ChatBubble } from "./chat-service.js";
import { indexedDbKeyStore } from "./keystore-idb.js";

const STORAGE_PREFIX = "gram-pending-dms:";
const KEY_SLOT = "aes-key";
const AAD_PREFIX = "gram-pending-dms:v1:";
const IV_BYTES = 12;

export interface QueuedPendingMessage {
  id: string;
  recipient: AccountId;
  text: string;
  sentAt: string;
}

export type PendingDmQueueMap = Record<AccountId, QueuedPendingMessage[]>;

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  ct: string;
}

// Per-account in-memory fallback when IndexedDB is unavailable (e.g. jsdom unit tests).
const memoryKeyCache = new Map<string, CryptoKey>();
const pendingKeyLoads = new Map<string, Promise<CryptoKey>>();

export function pendingDmStorageKey(accountId: AccountId): string {
  return `${STORAGE_PREFIX}${accountId}`;
}

function aadFor(accountId: AccountId): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`${AAD_PREFIX}${accountId}`);
  const buf = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(buf).set(encoded);
  return new Uint8Array(buf);
}

async function loadOrCreateAccountKey(accountId: AccountId): Promise<CryptoKey> {
  const cached = memoryKeyCache.get(accountId);
  if (cached) return cached;
  const inflight = pendingKeyLoads.get(accountId);
  if (inflight) return inflight;

  const task = (async () => {
    const store = indexedDbKeyStore(`pending-dms:${accountId}`);
    try {
      const existing = await store.getKey(KEY_SLOT);
      if (existing) {
        memoryKeyCache.set(accountId, existing);
        return existing;
      }
    } catch {
      // Fall through to generate a fresh key.
    }
    const generated = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    try {
      const saved = await store.putKey(KEY_SLOT, generated);
      if (!saved) {
        const raced = await store.getKey(KEY_SLOT);
        if (raced) {
          memoryKeyCache.set(accountId, raced);
          return raced;
        }
      }
    } catch {
      // Keep the generated non-extractable key in memory for this session.
    }
    memoryKeyCache.set(accountId, generated);
    return generated;
  })();

  pendingKeyLoads.set(accountId, task);
  try {
    return await task;
  } finally {
    if (pendingKeyLoads.get(accountId) === task) {
      pendingKeyLoads.delete(accountId);
    }
  }
}

function sanitizeQueueMap(raw: unknown): PendingDmQueueMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: PendingDmQueueMap = {};
  for (const [peer, list] of Object.entries(raw as Record<string, unknown>)) {
    const parsedPeer = parseAccountId(peer);
    if (!parsedPeer.ok || !Array.isArray(list)) continue;
    const seen = new Set<string>();
    const clean: QueuedPendingMessage[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<QueuedPendingMessage>;
      if (
        typeof rec.id !== "string" ||
        rec.id.length === 0 ||
        typeof rec.text !== "string" ||
        typeof rec.sentAt !== "string"
      ) {
        continue;
      }
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      clean.push({
        id: rec.id,
        recipient: parsedPeer.accountId,
        text: rec.text,
        sentAt: rec.sentAt,
      });
    }
    if (clean.length > 0) {
      clean.sort((a, b) => a.sentAt.localeCompare(b.sentAt));
      out[parsedPeer.accountId] = clean;
    }
  }
  return out;
}

function readRawEnvelope(accountId: AccountId): EncryptedEnvelope | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(pendingDmStorageKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<EncryptedEnvelope>;
    if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.ct !== "string") {
      return null;
    }
    return { v: 1, iv: parsed.iv, ct: parsed.ct };
  } catch {
    return null;
  }
}

function writeRawEnvelope(accountId: AccountId, envelope: EncryptedEnvelope | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    const key = pendingDmStorageKey(accountId);
    if (!envelope) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(envelope));
    }
  } catch {
    // Ignore storage quota errors.
  }
}

/**
 * Load and decrypt all locally queued pending DM messages for `accountId`.
 * Returns an empty map if nothing is stored or decryption fails.
 */
export async function loadPendingDmQueue(accountId: AccountId): Promise<PendingDmQueueMap> {
  if (!parseAccountId(accountId).ok) return {};
  const envelope = readRawEnvelope(accountId);
  if (!envelope) return {};
  try {
    const key = await loadOrCreateAccountKey(accountId);
    const ivRaw = decodeBase64Url(envelope.iv);
    const ctRaw = decodeBase64Url(envelope.ct);
    if (!ivRaw || !ctRaw || ivRaw.byteLength !== IV_BYTES) return {};
    const ivBuf = new ArrayBuffer(ivRaw.byteLength);
    new Uint8Array(ivBuf).set(ivRaw);
    const ctBuf = new ArrayBuffer(ctRaw.byteLength);
    new Uint8Array(ctBuf).set(ctRaw);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(ivBuf), additionalData: aadFor(accountId) },
      key,
      new Uint8Array(ctBuf),
    );
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as { peers?: unknown };
    return sanitizeQueueMap(parsed.peers);
  } catch {
    return {};
  }
}

async function savePendingDmQueue(accountId: AccountId, map: PendingDmQueueMap): Promise<void> {
  const peers: PendingDmQueueMap = {};
  for (const [peer, list] of Object.entries(map)) {
    if (list.length > 0) peers[peer] = list;
  }
  if (Object.keys(peers).length === 0) {
    writeRawEnvelope(accountId, null);
    return;
  }
  const key = await loadOrCreateAccountKey(accountId);
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTES));
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(JSON.stringify({ peers }));
  const plainBuf = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(plainBuf).set(encoded);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aadFor(accountId) },
    key,
    new Uint8Array(plainBuf),
  );
  writeRawEnvelope(accountId, {
    v: 1,
    iv: encodeBase64Url(iv),
    ct: encodeBase64Url(new Uint8Array(ct)),
  });
}

// Per-account write serialization so concurrent enqueues/removals never clobber each other.
const accountLocks = new Map<string, Promise<unknown>>();

function withAccountLock<T>(accountId: AccountId, fn: () => Promise<T>): Promise<T> {
  const prev = accountLocks.get(accountId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  accountLocks.set(accountId, next);
  void next.finally(() => {
    if (accountLocks.get(accountId) === next) accountLocks.delete(accountId);
  });
  return next;
}

export async function enqueuePendingDmMessage(
  accountId: AccountId,
  recipient: AccountId,
  text: string,
  options?: { id?: string; sentAt?: string },
): Promise<QueuedPendingMessage> {
  const parsedAccount = parseAccountId(accountId);
  const parsedRecipient = parseAccountId(recipient);
  if (!parsedAccount.ok) throw new Error(parsedAccount.message);
  if (!parsedRecipient.ok) throw new Error(parsedRecipient.message);
  if (parsedAccount.accountId === parsedRecipient.accountId) {
    throw new Error("Cannot queue a pending DM to yourself.");
  }

  const msg: QueuedPendingMessage = {
    id: options?.id ?? crypto.randomUUID(),
    recipient: parsedRecipient.accountId,
    text,
    sentAt: options?.sentAt ?? new Date().toISOString(),
  };

  await withAccountLock(parsedAccount.accountId, async () => {
    const map = await loadPendingDmQueue(parsedAccount.accountId);
    const list = map[parsedRecipient.accountId] ?? [];
    if (!list.some((item) => item.id === msg.id)) {
      map[parsedRecipient.accountId] = [...list, msg].sort((a, b) =>
        a.sentAt.localeCompare(b.sentAt),
      );
      await savePendingDmQueue(parsedAccount.accountId, map);
    }
  });

  return msg;
}

export async function removePendingDmMessages(
  accountId: AccountId,
  recipient: AccountId,
  ids: readonly string[],
): Promise<QueuedPendingMessage[]> {
  if (ids.length === 0) return [];
  const drop = new Set(ids);
  return withAccountLock(accountId, async () => {
    const map = await loadPendingDmQueue(accountId);
    const list = map[recipient] ?? [];
    const remaining = list.filter((item) => !drop.has(item.id));
    if (remaining.length > 0) map[recipient] = remaining;
    else delete map[recipient];
    await savePendingDmQueue(accountId, map);
    return remaining;
  });
}

export async function clearPendingDmPeer(
  accountId: AccountId,
  recipient: AccountId,
): Promise<void> {
  await withAccountLock(accountId, async () => {
    const map = await loadPendingDmQueue(accountId);
    if (!(recipient in map)) return;
    delete map[recipient];
    await savePendingDmQueue(accountId, map);
  });
}

export function pendingMessageToBubble(
  sender: AccountId,
  message: QueuedPendingMessage,
): ChatBubble {
  return {
    id: message.id,
    from: sender,
    text: message.text,
    sentAt: message.sentAt,
    pending: true,
  };
}

/** Test helper: drop cached in-memory CryptoKeys so tests can verify persistence/isolation. */
export function resetPendingDmKeyCacheForTests(): void {
  memoryKeyCache.clear();
  pendingKeyLoads.clear();
}
