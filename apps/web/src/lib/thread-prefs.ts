import { notificationsEnabled, setNotificationsEnabled } from "./notifications.js";

const THREAD_PREFS_KEY = "gram-thread-prefs";

export interface ThreadPrefsRecord {
  muted?: boolean;
  markedUnread?: boolean;
  /** Number of peer messages already acknowledged as read via "Mark as read". */
  readUpTo?: number;
  deleted?: boolean;
  /** Highest topic sequence hidden by "Clear chat" on any device of this account. */
  clearedUpToSeq?: number;
}

export type ThreadPrefsStore = Record<string, ThreadPrefsRecord>;
type AccountThreadPrefsStore = Record<string, ThreadPrefsStore>;

function readAll(): AccountThreadPrefsStore {
  try {
    const raw = localStorage.getItem(THREAD_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as AccountThreadPrefsStore;
  } catch {
    return {};
  }
}

export function readThreadPrefs(accountId: string): ThreadPrefsStore {
  const store = readAll()[accountId];
  if (!store || typeof store !== "object" || Array.isArray(store)) return {};
  return { ...store };
}

export function writeThreadPrefs(accountId: string, store: ThreadPrefsStore): void {
  const all = readAll();
  all[accountId] = store;
  try {
    localStorage.setItem(THREAD_PREFS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or privacy-mode errors; in-memory state still updates.
  }
}

export function isThreadMuted(
  accountId: string,
  threadKey: string,
  prefs?: ThreadPrefsStore,
): boolean {
  const record = prefs?.[threadKey] ?? readThreadPrefs(accountId)[threadKey];
  if (typeof record?.muted === "boolean") return record.muted;
  return !notificationsEnabled(accountId, threadKey);
}

export function isThreadMarkedUnread(
  accountId: string,
  threadKey: string,
  prefs?: ThreadPrefsStore,
): boolean {
  const record = prefs?.[threadKey] ?? readThreadPrefs(accountId)[threadKey];
  return Boolean(record?.markedUnread);
}

export function isThreadDeleted(
  accountId: string,
  threadKey: string,
  prefs?: ThreadPrefsStore,
): boolean {
  const record = prefs?.[threadKey] ?? readThreadPrefs(accountId)[threadKey];
  return Boolean(record?.deleted);
}

export function updateThreadPrefs(
  accountId: string,
  threadKey: string,
  patch: Partial<ThreadPrefsRecord>,
): ThreadPrefsStore {
  const current = readThreadPrefs(accountId);
  const nextRecord: ThreadPrefsRecord = {
    ...(current[threadKey] ?? {}),
    ...patch,
  };
  const next: ThreadPrefsStore = { ...current, [threadKey]: nextRecord };
  writeThreadPrefs(accountId, next);
  if (typeof patch.muted === "boolean") {
    setNotificationsEnabled(accountId, threadKey, !patch.muted);
  }
  return next;
}
