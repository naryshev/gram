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
    const store = indexedDbKeyStore(pendingDmKeyNamespace(accountId));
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

type RawEnvelopeRead =
  | { status: "missing" }
  | { status: "corrupt" }
  | { status: "ok"; envelope: EncryptedEnvelope };

function readRawEnvelope(accountId: AccountId): RawEnvelopeRead {
  if (typeof localStorage === "undefined") return { status: "missing" };
  let raw: string | null;
  try {
    raw = localStorage.getItem(pendingDmStorageKey(accountId));
  } catch {
    return { status: "missing" };
  }
  if (!raw) return { status: "missing" };
  try {
    const parsed = JSON.parse(raw) as Partial<EncryptedEnvelope>;
    if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.ct !== "string") {
      return { status: "corrupt" };
    }
    return { status: "ok", envelope: { v: 1, iv: parsed.iv, ct: parsed.ct } };
  } catch {
    return { status: "corrupt" };
  }
}

/** Thrown when the stored queue exists but cannot be decrypted. The ciphertext is left untouched. */
export class PendingDmQueueLockedError extends Error {
  readonly accountId: AccountId;
  constructor(accountId: AccountId) {
    super("Queued messages could not be decrypted on this device.");
    this.name = "PendingDmQueueLockedError";
    this.accountId = accountId;
  }
}

export function isPendingDmQueueLockedError(cause: unknown): boolean {
  return cause instanceof PendingDmQueueLockedError;
}

/** Accounts whose stored queue failed to decrypt (fail closed until it decrypts again). */
const lockedAccounts = new Set<string>();
const lockedListeners = new Set<() => void>();

function setLocked(accountId: AccountId, locked: boolean): void {
  const had = lockedAccounts.has(accountId);
  if (had === locked) return;
  if (locked) lockedAccounts.add(accountId);
  else lockedAccounts.delete(accountId);
  for (const listener of lockedListeners) listener();
}

export function isPendingDmQueueLocked(accountId: AccountId): boolean {
  return lockedAccounts.has(accountId);
}

export function subscribePendingDmQueueLock(listener: () => void): () => void {
  lockedListeners.add(listener);
  return () => {
    lockedListeners.delete(listener);
  };
}

export function pendingDmKeyNamespace(accountId: AccountId): string {
  return "pending-dms:" + accountId;
}

async function loadExistingAccountKey(accountId: AccountId): Promise<CryptoKey | null> {
  const cached = memoryKeyCache.get(accountId);
  if (cached) return cached;
  try {
    const existing = await indexedDbKeyStore(pendingDmKeyNamespace(accountId)).getKey(KEY_SLOT);
    if (existing) {
      memoryKeyCache.set(accountId, existing);
      return existing;
    }
  } catch {
    // Treat unreadable key storage as a missing key; fail closed below.
  }
  return null;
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
 * Returns an empty map if nothing is stored.
 * Fails closed: if stored data exists but cannot be decrypted (missing key,
 * wrong key, corrupt envelope), throws PendingDmQueueLockedError and never
 * modifies the stored ciphertext.
 */
export async function loadPendingDmQueue(accountId: AccountId): Promise<PendingDmQueueMap> {
  if (!parseAccountId(accountId).ok) return {};
  const read = readRawEnvelope(accountId);
  if (read.status === "missing") {
    setLocked(accountId, false);
    return {};
  }
  try {
    if (read.status === "corrupt") throw new Error("corrupt envelope");
    const envelope = read.envelope;
    const key = await loadExistingAccountKey(accountId);
    if (!key) throw new Error("missing key");
    const ivRaw = decodeBase64Url(envelope.iv);
    const ctRaw = decodeBase64Url(envelope.ct);
    if (!ivRaw || !ctRaw || ivRaw.byteLength !== IV_BYTES) throw new Error("bad envelope");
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
    setLocked(accountId, false);
    return sanitizeQueueMap(parsed.peers);
  } catch {
    setLocked(accountId, true);
    throw new PendingDmQueueLockedError(accountId);
  }
}

/** Best-effort read for display paths: empty map when locked (the lock state is reported separately). */
export async function loadPendingDmQueueOrEmpty(accountId: AccountId): Promise<PendingDmQueueMap> {
  try {
    return await loadPendingDmQueue(accountId);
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

function withInTabLock<T>(
  locks: Map<string, Promise<unknown>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  locks.set(key, next);
  void next.catch(() => undefined).finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  });
  return next;
}

/**
 * Run `fn` while holding the named Web Lock (shared across tabs of this origin).
 * Falls back to running `fn` directly where navigator.locks is unavailable;
 * callers keep their in-tab serialization in that case.
 */
export async function withCrossTabLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined;
  if (!locks || typeof locks.request !== "function") return fn();
  return (await locks.request(name, async () => fn())) as T;
}

export function pendingDmQueueLockName(accountId: AccountId): string {
  return "gram-pending-dms-queue:" + accountId;
}

export function pendingDmFlushLockName(accountId: AccountId, peer: AccountId): string {
  return "gram-pending-dm-flush:" + accountId + ":" + peer;
}

function withAccountLock<T>(accountId: AccountId, fn: () => Promise<T>): Promise<T> {
  return withInTabLock(accountLocks, accountId, () =>
    withCrossTabLock(pendingDmQueueLockName(accountId), fn),
  );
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
  options?: { queueFailed?: boolean },
): ChatBubble {
  return {
    id: message.id,
    from: sender,
    text: message.text,
    sentAt: message.sentAt,
    pending: true,
    ...(options?.queueFailed ? { queueFailed: true } : {}),
  };
}

/**
 * Sign-out cleanup for one account: drop its in-memory key and delete its
 * IndexedDB key namespace ("pending-dms:<account>:aes-key"). The localStorage
 * ciphertext is removed by clearAccountLocalData via pendingDmStorageKey.
 */
export async function forgetPendingDmKey(accountId: AccountId): Promise<void> {
  memoryKeyCache.delete(accountId);
  pendingKeyLoads.delete(accountId);
  lockedAccounts.delete(accountId);
  clearPendingFlushedMarkers(accountId);
  clearPendingUpsertFailures(accountId);
  try {
    await indexedDbKeyStore(pendingDmKeyNamespace(accountId)).del(KEY_SLOT);
  } catch {
    // Best effort.
  }
}

// ---------------------------------------------------------------------------
// Pending /flushed markers (C3): rows whose local queue was fully delivered but
// whose POST /flushed call failed. Retried on the next sync. Per account.
// ---------------------------------------------------------------------------

const FLUSHED_MARKER_PREFIX = "gram-pending-dm-flushed:";

export function pendingDmFlushedMarkerKey(accountId: AccountId): string {
  return FLUSHED_MARKER_PREFIX + accountId;
}

export interface PendingFlushedMarker {
  id: string;
  peer: AccountId;
}

export function readPendingFlushedMarkers(accountId: AccountId): PendingFlushedMarker[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(pendingDmFlushedMarkerKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is PendingFlushedMarker =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as PendingFlushedMarker).id === "string" &&
        typeof (item as PendingFlushedMarker).peer === "string" &&
        parseAccountId((item as PendingFlushedMarker).peer).ok,
    );
  } catch {
    return [];
  }
}

function writePendingFlushedMarkers(accountId: AccountId, markers: PendingFlushedMarker[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (markers.length === 0) localStorage.removeItem(pendingDmFlushedMarkerKey(accountId));
    else localStorage.setItem(pendingDmFlushedMarkerKey(accountId), JSON.stringify(markers));
  } catch {
    // Ignore storage errors.
  }
}

export function addPendingFlushedMarker(accountId: AccountId, marker: PendingFlushedMarker): void {
  const markers = readPendingFlushedMarkers(accountId).filter((m) => m.id !== marker.id);
  markers.push(marker);
  writePendingFlushedMarkers(accountId, markers);
}

export function removePendingFlushedMarker(accountId: AccountId, id: string): void {
  writePendingFlushedMarkers(
    accountId,
    readPendingFlushedMarkers(accountId).filter((m) => m.id !== id),
  );
}

export function clearPendingFlushedMarkers(accountId: AccountId): void {
  writePendingFlushedMarkers(accountId, []);
}

// ---------------------------------------------------------------------------
// Upsert failures (C4): peers whose server metadata upsert failed. Per account.
// ---------------------------------------------------------------------------

const UPSERT_FAILED_PREFIX = "gram-pending-dm-upsert-failed:";

export function pendingDmUpsertFailedKey(accountId: AccountId): string {
  return UPSERT_FAILED_PREFIX + accountId;
}

export function readPendingUpsertFailures(accountId: AccountId): AccountId[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(pendingDmUpsertFailedKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((p): p is string => typeof p === "string" && parseAccountId(p).ok);
  } catch {
    return [];
  }
}

export function setPendingUpsertFailure(accountId: AccountId, peer: AccountId, failed: boolean): void {
  const current = new Set(readPendingUpsertFailures(accountId));
  if (failed) current.add(peer);
  else current.delete(peer);
  try {
    if (typeof localStorage === "undefined") return;
    if (current.size === 0) localStorage.removeItem(pendingDmUpsertFailedKey(accountId));
    else localStorage.setItem(pendingDmUpsertFailedKey(accountId), JSON.stringify([...current]));
  } catch {
    // Ignore storage errors.
  }
}

export function clearPendingUpsertFailures(accountId: AccountId): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(pendingDmUpsertFailedKey(accountId));
  } catch {
    // Ignore.
  }
}

/** Test helper: drop cached in-memory CryptoKeys so tests can verify persistence/isolation. */
export function resetPendingDmKeyCacheForTests(): void {
  memoryKeyCache.clear();
  pendingKeyLoads.clear();
}
