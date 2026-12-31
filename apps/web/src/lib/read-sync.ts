import type { ChatThreadStatePatch } from "@gram/api-client";
import { readThreadPrefs, writeThreadPrefs } from "./thread-prefs.js";

export const READ_SYNC_DEBOUNCE_MS = 300;

type Send = (threadKey: string, patch: ChatThreadStatePatch) => Promise<boolean | void> | void;

interface PendingRead {
  accountId: string;
  threadKey: string;
  revision: number;
  timer: ReturnType<typeof setTimeout>;
  send: Send;
}

const pending = new Map<string, PendingRead>();
const inFlight = new Map<string, number>();
let revision = 0;

const id = (accountId: string, threadKey: string) => JSON.stringify([accountId, threadKey]);

export function nextReadRevision(): number {
  revision = Math.max(Date.now(), revision + 1);
  return revision;
}

export function takePendingRead(accountId: string, threadKey: string): PendingRead | null {
  const key = id(accountId, threadKey);
  const item = pending.get(key);
  if (!item) return null;
  clearTimeout(item.timer);
  pending.delete(key);
  return item;
}

export function currentReadPatch(accountId: string, threadKey: string): ChatThreadStatePatch {
  const pref = readThreadPrefs(accountId)[threadKey];
  const patch: ChatThreadStatePatch = { markedUnread: Boolean(pref?.markedUnread) };
  if (typeof pref?.readUpTo === "number") patch.readUpTo = pref.readUpTo;
  return patch;
}

export function acknowledgeRead(
  accountId: string,
  threadKey: string,
  rev: number | undefined,
): void {
  if (rev === undefined) return;
  const prefs = readThreadPrefs(accountId);
  const pref = prefs[threadKey];
  if (!pref || pref.readPending !== rev) return;
  const next = { ...pref };
  delete next.readPending;
  prefs[threadKey] = next;
  writeThreadPrefs(accountId, prefs);
}

export function watchReadWrite(
  accountId: string,
  threadKey: string,
  result: Promise<boolean | void> | void,
  rev: number | undefined,
): void {
  if (!result) return;
  const key = id(accountId, threadKey);
  inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
  void Promise.resolve(result)
    .then((ok) => {
      if (ok === true) acknowledgeRead(accountId, threadKey, rev);
    })
    .catch(() => {
      // The persisted pending revision is retried after the next server sync.
    })
    .finally(() => {
      const remaining = (inFlight.get(key) ?? 1) - 1;
      if (remaining > 0) inFlight.set(key, remaining);
      else inFlight.delete(key);
    });
}

export function queueReadSync(accountId: string, threadKey: string, send: Send): void {
  takePendingRead(accountId, threadKey);
  const key = id(accountId, threadKey);
  const rev = readThreadPrefs(accountId)[threadKey]?.readPending;
  if (rev === undefined) return;
  const timer = setTimeout(() => flushReadSync(accountId, threadKey), READ_SYNC_DEBOUNCE_MS);
  pending.set(key, { accountId, threadKey, revision: rev, timer, send });
}

export function flushReadSync(
  accountId: string,
  threadKey: string,
  activeAccount?: string | null,
): void {
  const item = takePendingRead(accountId, threadKey);
  if (!item) return;
  if (activeAccount !== undefined && activeAccount !== accountId) return;
  try {
    watchReadWrite(
      accountId,
      threadKey,
      item.send(threadKey, currentReadPatch(accountId, threadKey)),
      item.revision,
    );
  } catch {
    // Local read state remains available.
  }
}

export function flushAllReadSyncs(): void {
  for (const item of [...pending.values()]) flushReadSync(item.accountId, item.threadKey);
}

export function hasQueuedReadSync(accountId: string, threadKey: string): boolean {
  const key = id(accountId, threadKey);
  return pending.has(key) || inFlight.has(key);
}
