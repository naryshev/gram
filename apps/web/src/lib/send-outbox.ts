import type { AccountId } from "@gram/protocol";
import type { ChatBubble, ChatService } from "./chat-service.js";
import { useSession } from "../state/session.js";

/**
 * Optimistic outgoing messages: shown immediately with a "sending" state and
 * delivered in order once the thread is ready. Persisted per account so a reload
 * does not lose an unsent message.
 */
export interface OutboxItem {
  id: string;
  peer: string;
  text: string;
  sentAt: string;
  status: "sending" | "waiting-wallet" | "failed";
  error?: string;
}

type OutboxMap = Record<string, OutboxItem[]>;

const PREFIX = "gram-send-outbox:";
/** Stop retrying an unsent message after this window and surface a tap-to-retry failure. */
export const OUTBOX_WAIT_TIMEOUT_MS = 22_000;
const RETRY_INTERVAL_MS = 1500;

let snapshot: { accountId: AccountId | null; items: OutboxMap } = { accountId: null, items: {} };
const listeners = new Set<() => void>();
const attemptStartedAt = new Map<string, number>();

function emit(): void {
  for (const l of listeners) l();
}

function key(accountId: AccountId): string {
  return PREFIX + accountId;
}

function read(accountId: AccountId): OutboxMap {
  try {
    const raw = localStorage.getItem(key(accountId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as OutboxMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function write(accountId: AccountId, items: OutboxMap): void {
  try {
    const nonEmpty = Object.fromEntries(Object.entries(items).filter(([, list]) => list.length > 0));
    if (Object.keys(nonEmpty).length === 0) localStorage.removeItem(key(accountId));
    else localStorage.setItem(key(accountId), JSON.stringify(nonEmpty));
  } catch {
    // Storage unavailable: keep in memory only.
  }
}

export function subscribeOutbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getOutboxSnapshot(): { accountId: AccountId | null; items: OutboxMap } {
  return snapshot;
}

export function setOutboxAccount(accountId: AccountId | null): void {
  if (snapshot.accountId === accountId) return;
  snapshot = accountId ? { accountId, items: read(accountId) } : { accountId: null, items: {} };
  emit();
}

function update(accountId: AccountId, peer: string, fn: (list: OutboxItem[]) => OutboxItem[]): void {
  if (snapshot.accountId !== accountId) {
    // Another account is active: persist into this account's own namespace only.
    const stored = read(accountId);
    write(accountId, { ...stored, [peer]: fn(stored[peer] ?? []) });
    return;
  }
  const next = { ...snapshot.items, [peer]: fn(snapshot.items[peer] ?? []) };
  snapshot = { accountId, items: next };
  write(accountId, next);
  emit();
}

export function outboxFor(accountId: AccountId, peer: string): OutboxItem[] {
  if (snapshot.accountId === accountId) return snapshot.items[peer] ?? [];
  return read(accountId)[peer] ?? [];
}

export function outboxPeers(accountId: AccountId): string[] {
  const items = snapshot.accountId === accountId ? snapshot.items : read(accountId);
  return Object.keys(items).filter((peer) => (items[peer] ?? []).length > 0);
}

export function enqueueOutbox(accountId: AccountId, peer: string, text: string): OutboxItem {
  const item: OutboxItem = {
    id: crypto.randomUUID(),
    peer,
    text,
    sentAt: new Date().toISOString(),
    status: "sending",
  };
  attemptStartedAt.set(item.id, Date.now());
  update(accountId, peer, (list) => [...list, item]);
  return item;
}

export function removeOutboxItem(accountId: AccountId, peer: string, id: string): void {
  attemptStartedAt.delete(id);
  update(accountId, peer, (list) => list.filter((item) => item.id !== id));
}

export function markOutboxFailed(accountId: AccountId, peer: string, id: string, error: string): void {
  attemptStartedAt.delete(id);
  update(accountId, peer, (list) =>
    list.map((item) => (item.id === id ? { ...item, status: "failed", error } : item)),
  );
}

export function markOutboxWaitingWallet(accountId: AccountId, peer: string, id: string): void {
  update(accountId, peer, (list) =>
    list.map((item) =>
      item.id === id && item.status !== "waiting-wallet"
        ? { ...item, status: "waiting-wallet", error: undefined }
        : item,
    ),
  );
}

export function markOutboxSending(accountId: AccountId, peer: string, id: string): void {
  attemptStartedAt.set(id, Date.now());
  update(accountId, peer, (list) =>
    list.map((item) => (item.id === id ? { ...item, status: "sending", error: undefined } : item)),
  );
}

export function outboxBubble(accountId: AccountId, item: OutboxItem): ChatBubble {
  return {
    id: item.id,
    from: accountId,
    text: item.text,
    sentAt: item.sentAt,
    sending: item.status === "sending",
    waitingWallet: item.status === "waiting-wallet",
    sendFailed: item.status === "failed",
  };
}

export function clearOutboxForAccount(accountId: AccountId): void {
  try {
    localStorage.removeItem(key(accountId));
  } catch {
    // ignore
  }
  if (snapshot.accountId === accountId) {
    snapshot = { accountId, items: {} };
    emit();
  }
}

const flushing = new Map<string, Promise<void>>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const deliveredListeners = new Set<(peer: string, bubble: ChatBubble, id: string) => void>();

export function onOutboxDelivered(
  listener: (peer: string, bubble: ChatBubble, id: string) => void,
): () => void {
  deliveredListeners.add(listener);
  return () => {
    deliveredListeners.delete(listener);
  };
}

function rateLimitRetryDelayMs(cause: unknown): number | null {
  if (cause && typeof cause === "object") {
    const rec = cause as { status?: unknown; retryAfterMs?: unknown };
    if (rec.status === 429) {
      return typeof rec.retryAfterMs === "number" && rec.retryAfterMs > 0
        ? Math.min(60_000, rec.retryAfterMs)
        : RETRY_INTERVAL_MS;
    }
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/\b429\b|too many requests|rate.?limit/i.test(message)) {
    return RETRY_INTERVAL_MS;
  }
  return null;
}

function isNotReadyError(cause: unknown): boolean {
  if (rateLimitRetryDelayMs(cause) !== null) return true;
  const message = cause instanceof Error ? cause.message : String(cause);
  return (
    /not ready/i.test(message) ||
    /still loading/i.test(message) ||
    /both wallets are ready/i.test(message) ||
    /Connect a wallet/i.test(message) ||
    /device link/i.test(message) ||
    /Load failed/i.test(message) ||
    /network/i.test(message) ||
    /fetch/i.test(message) ||
    /timed? ?out/i.test(message) ||
    /connection/i.test(message)
  );
}

function hasTimedOut(item: OutboxItem): boolean {
  const started = attemptStartedAt.get(item.id) ?? Date.parse(item.sentAt);
  if (!Number.isFinite(started)) return false;
  return Date.now() - started >= OUTBOX_WAIT_TIMEOUT_MS;
}

function scheduleRetry(
  chat: ChatService,
  accountId: AccountId,
  peer: string,
  delayMs = RETRY_INTERVAL_MS,
): void {
  const key = `${accountId}:${peer}`;
  if (retryTimers.has(key)) return;
  retryTimers.set(
    key,
    setTimeout(() => {
      retryTimers.delete(key);
      void flushOutbox(chat, accountId, peer);
    }, delayMs),
  );
}

/**
 * Deliver queued optimistic messages for one thread, in order, single-flight per
 * account+thread. Messages wait while the thread is not ready, show "Waiting for
 * wallet approval" when a device link is pending, and fail cleanly after
 * OUTBOX_WAIT_TIMEOUT_MS instead of spinning forever.
 */
export function flushOutbox(chat: ChatService, accountId: AccountId, peer: string): Promise<void> {
  const key = `${accountId}:${peer}`;
  const existing = flushing.get(key);
  if (existing) return existing;
  const task = (async () => {
    for (;;) {
      const next = outboxFor(accountId, peer).find(
        (item) => item.status === "sending" || item.status === "waiting-wallet",
      );
      if (!next) return;
      if (!attemptStartedAt.has(next.id)) {
        const parsed = Date.parse(next.sentAt);
        attemptStartedAt.set(next.id, Number.isFinite(parsed) ? parsed : Date.now());
      }
      if (chat.whenReady) await chat.whenReady();
      // Account-switch guard: never deliver this account's queued messages as another account.
      const active = useSession.getState().session?.accountId;
      if (active && active !== accountId) return;
      const self = peer === accountId;

      if (!self && chat.deviceLinkPending?.()) {
        if (hasTimedOut(next)) {
          markOutboxFailed(accountId, peer, next.id, "Wallet approval timed out. Tap to retry.");
          continue;
        }
        markOutboxWaitingWallet(accountId, peer, next.id);
        scheduleRetry(chat, accountId, peer);
        return;
      }

      const known = chat.hasKnownDm ? chat.hasKnownDm(peer) : Boolean(chat.hasActiveDm?.(peer));
      if (!self && !known && !chat.hasActiveDm?.(peer)) {
        // No DM thread yet.
        if (chat.sendPendingDm) {
          let lookupActive = false;
          try {
            lookupActive = Boolean((await chat.lookupWallet(peer)).gramDeviceActive);
          } catch {
            if (hasTimedOut(next)) {
              markOutboxFailed(accountId, peer, next.id, "Could not reach directory. Tap to retry.");
              continue;
            }
            scheduleRetry(chat, accountId, peer);
            return;
          }
          if (!lookupActive) {
            try {
              const bubble = await chat.sendPendingDm(peer, next.text);
              removeOutboxItem(accountId, peer, next.id);
              for (const l of deliveredListeners) l(peer, { ...bubble, id: next.id }, next.id);
            } catch (cause) {
              if (isNotReadyError(cause) && !hasTimedOut(next)) {
                scheduleRetry(chat, accountId, peer);
                return;
              }
              markOutboxFailed(accountId, peer, next.id, cause instanceof Error ? cause.message : String(cause));
            }
            continue;
          }
          try {
            await chat.openPeer(peer);
          } catch {
            // checked below
          }
        }
      }
      if (!self && chat.ensureDmMls) {
        const hasMls = await chat.ensureDmMls(peer).catch(() => false);
        if (!hasMls) {
          // Placeholder DM on a new/re-linked device with no local MLS state: establish a fresh MLS session.
          try {
            await chat.openPeer(peer);
          } catch {
            // checked below
          }
        }
      }
      if (chat.isThreadReady && !chat.isThreadReady(peer)) {
        if (hasTimedOut(next)) {
          markOutboxFailed(accountId, peer, next.id, "Message could not be sent. Tap to retry.");
          continue;
        }
        if (chat.deviceLinkPending?.()) {
          markOutboxWaitingWallet(accountId, peer, next.id);
        }
        scheduleRetry(chat, accountId, peer);
        return;
      }
      try {
        const sent = await chat.sendText(peer, next.text, next.id);
        removeOutboxItem(accountId, peer, next.id);
        const bubble: ChatBubble = sent ?? { id: next.id, from: accountId, text: next.text };
        for (const l of deliveredListeners) l(peer, { ...bubble, id: bubble.id ?? next.id }, next.id);
      } catch (cause) {
        const rateDelay = rateLimitRetryDelayMs(cause);
        if (rateDelay !== null) {
          scheduleRetry(chat, accountId, peer, rateDelay);
          return;
        }
        if (isNotReadyError(cause) && !hasTimedOut(next)) {
          if (chat.deviceLinkPending?.()) {
            markOutboxWaitingWallet(accountId, peer, next.id);
          }
          scheduleRetry(chat, accountId, peer);
          return;
        }
        markOutboxFailed(accountId, peer, next.id, cause instanceof Error ? cause.message : String(cause));
      }
    }
  })().finally(() => {
    if (flushing.get(key) === task) flushing.delete(key);
  });
  flushing.set(key, task);
  return task;
}

export function flushAllOutbox(chat: ChatService, accountId: AccountId): void {
  for (const peer of outboxPeers(accountId)) void flushOutbox(chat, accountId, peer);
}

export function retryOutboxItem(chat: ChatService, accountId: AccountId, peer: string, id: string): void {
  markOutboxSending(accountId, peer, id);
  void flushOutbox(chat, accountId, peer);
}
