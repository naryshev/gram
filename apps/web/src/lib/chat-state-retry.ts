import type { ChatBubble } from "./chat-service.js";

export const CHAT_CLEAR_RESTORED_EVENT = "gram-chat-clear-restored";
export const CHAT_STATE_MAX_BACKOFF_MS = 60_000;

export interface ChatClearRestore {
  accountId: string;
  threadKey: string;
  messages: ChatBubble[];
}

export function parseRetryAfter(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** Exponential backoff with positive jitter; never shorter than the server's Retry-After. */
export function chatStateBackoffDelay(
  attempt: number,
  retryAfterMs = 0,
  random = Math.random(),
): number {
  const base = Math.min(CHAT_STATE_MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempt, 16));
  const jittered = Math.min(CHAT_STATE_MAX_BACKOFF_MS, base + Math.floor(base * 0.25 * random));
  if (retryAfterMs <= 0) return jittered;
  // Retry-After is a minimum. Only the client-generated exponential delay is capped.
  if (retryAfterMs >= CHAT_STATE_MAX_BACKOFF_MS) return retryAfterMs;
  return Math.max(
    jittered,
    Math.min(CHAT_STATE_MAX_BACKOFF_MS, retryAfterMs + Math.floor(250 * random)),
  );
}

interface PendingClear {
  previous: number | undefined;
  local: number;
  messages: ChatBubble[];
}

const pendingClears = new Map<string, PendingClear>();
const clearKey = (accountId: string, threadKey: string) => JSON.stringify([accountId, threadKey]);

export function getPendingClear(accountId: string, threadKey: string): PendingClear | undefined {
  return pendingClears.get(clearKey(accountId, threadKey));
}

export function setPendingClear(accountId: string, threadKey: string, value: PendingClear): void {
  pendingClears.set(clearKey(accountId, threadKey), value);
}

export function deletePendingClear(accountId: string, threadKey: string): void {
  pendingClears.delete(clearKey(accountId, threadKey));
}

export function clearPendingClears(): void {
  pendingClears.clear();
}
