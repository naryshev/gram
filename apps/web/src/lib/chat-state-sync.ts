import { TYPING_SETTINGS_EVENT } from "./typing.js";
import type { ChatStateResponse, ChatThreadState } from "@gram/api-client";
import {
  DEFAULT_GRAM_SETTINGS,
  readGramSettings,
  writeGramSettings,
  type GramSettings,
} from "./gram-settings.js";
import { readThreadPrefs, writeThreadPrefs, type ThreadPrefsRecord } from "./thread-prefs.js";
import { nextReadRevision } from "./read-sync.js";

let retryReadSync: ((accountId: string) => void) | null = null;

export function setReadSyncRetry(retry: ((accountId: string) => void) | null): void {
  retryReadSync = retry;
}

export const CHAT_STATE_EVENT = "gram-chat-state-applied";

const SYNCED_KEY = "gram-chat-state-synced:";

export function chatStateSynced(accountId: string): boolean {
  try {
    return localStorage.getItem(SYNCED_KEY + accountId) === "1";
  } catch {
    return false;
  }
}

export function markChatStateSynced(accountId: string): void {
  try {
    localStorage.setItem(SYNCED_KEY + accountId, "1");
  } catch {
    // Ignore storage errors.
  }
}

export interface LocalThreadUpload {
  threadKey: string;
  patch: {
    hidden?: boolean;
    clearedUpToSeq?: number;
    markedUnread?: boolean;
    readUpTo?: number | null;
    muted?: boolean | null;
  };
}

/** Local chat-list prefs that the server does not know yet (first sync after upgrade, or offline edits). */
export function localThreadUploads(
  accountId: string,
  server: readonly ChatThreadState[],
): LocalThreadUpload[] {
  const known = new Set(server.map((row) => row.threadKey));
  const prefs = readThreadPrefs(accountId);
  const uploads: LocalThreadUpload[] = [];
  for (const [threadKey, record] of Object.entries(prefs)) {
    if (known.has(threadKey)) continue;
    const patch: LocalThreadUpload["patch"] = {};
    if (record.deleted) patch.hidden = true;
    if (record.markedUnread) patch.markedUnread = true;
    if (typeof record.readUpTo === "number") patch.readUpTo = record.readUpTo;
    if (typeof record.muted === "boolean") patch.muted = record.muted;
    if (typeof record.clearedUpToSeq === "number" && record.clearedUpToSeq > 0) {
      patch.clearedUpToSeq = record.clearedUpToSeq;
    }
    if (Object.keys(patch).length > 0) uploads.push({ threadKey, patch });
  }
  return uploads;
}

export function localSettingsUpload(accountId: string, server: ChatStateResponse["settings"]): Partial<GramSettings> {
  const local = readGramSettings(accountId);
  const patch: Partial<GramSettings> = {};
  const keys = ["enterToSend", "messageNotifications", "groupNotifications", "uploadQuality"] as const;
  for (const key of keys) {
    if (server[key] !== undefined) continue;
    if (local[key] !== DEFAULT_GRAM_SETTINGS[key]) {
      (patch as Record<string, unknown>)[key] = local[key];
    }
  }
  return patch;
}

/** Apply the server snapshot. Server rows win; threads missing on the server keep local prefs. */
export function applyServerChatState(accountId: string, state: ChatStateResponse): void {
  const prefs = readThreadPrefs(accountId);
  let changed = false;
  for (const row of state.threads) {
    const current: ThreadPrefsRecord = { ...(prefs[row.threadKey] ?? {}) };
    const next: ThreadPrefsRecord = {
      ...current,
      deleted: row.hidden,
      markedUnread: row.markedUnread,
      clearedUpToSeq: Math.max(current.clearedUpToSeq ?? 0, row.clearedUpToSeq),
    };
    // Reading only moves forward, even when a snapshot predates a debounced write.
    const localRead = current.readUpTo;
    if (typeof localRead === "number" || typeof row.readUpTo === "number") {
      next.readUpTo = Math.max(localRead ?? 0, row.readUpTo ?? 0);
    }
    if (current.readPending !== undefined) {
      next.markedUnread = Boolean(current.markedUnread);
    }
    if (typeof localRead === "number" && localRead > (row.readUpTo ?? 0) && next.readPending === undefined) {
      next.readPending = nextReadRevision();
    }
    if (row.muted === null) delete next.muted;
    else next.muted = row.muted;
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      prefs[row.threadKey] = next;
      changed = true;
    }
  }
  if (changed) writeThreadPrefs(accountId, prefs);

  const settingsPatch: Partial<GramSettings> = {};
  for (const key of ["enterToSend", "messageNotifications", "groupNotifications", "uploadQuality"] as const) {
    const value = state.settings[key];
    if (value !== undefined) (settingsPatch as Record<string, unknown>)[key] = value;
  }
  settingsPatch.sendReadReceipts = state.readReceipts;
  writeGramSettings(accountId, settingsPatch);

  if (typeof window !== "undefined") {
    if (typeof state.typingIndicators === "boolean") {
      window.dispatchEvent(
        new CustomEvent(TYPING_SETTINGS_EVENT, { detail: state.typingIndicators }),
      );
    }
    window.dispatchEvent(new CustomEvent(CHAT_STATE_EVENT, { detail: accountId }));
  }
  retryReadSync?.(accountId);
}

export function clearedUpToSeq(accountId: string, threadKey: string): number {
  const value = readThreadPrefs(accountId)[threadKey]?.clearedUpToSeq;
  return typeof value === "number" && value > 0 ? value : 0;
}

export function dropClearedBubbles<T extends { sequence?: number; pending?: boolean; sending?: boolean }>(
  accountId: string,
  threadKey: string,
  bubbles: readonly T[],
): T[] {
  const cleared = clearedUpToSeq(accountId, threadKey);
  if (cleared <= 0) return [...bubbles];
  return bubbles.filter((bubble) => {
    if (bubble.pending || bubble.sending) return true;
    if (typeof bubble.sequence !== "number") return true;
    return bubble.sequence > cleared;
  });
}
