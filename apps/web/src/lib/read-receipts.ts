import { useSyncExternalStore } from "react";
import type { ConversationReceipt, WsReceiptEvent } from "@gram/api-client";
import type { ChatBubble } from "./chat-service.js";

let overrideEnabled: boolean | null = null;

/**
 * Read receipts UI matches Backend PR #70 (GET/POST /v1/conversations/:id/receipts
 * + WS "receipt" event + POST messages delivered: true).
 * Enabled by default; can be disabled via VITE_GRAM_READ_RECEIPTS=0 or in tests.
 */
export function readReceiptsEnabled(): boolean {
  if (overrideEnabled !== null) return overrideEnabled;
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  if (env?.VITE_GRAM_READ_RECEIPTS === "0") return false;
  return true;
}

export function setReadReceiptsEnabledForTest(value: boolean | null): void {
  overrideEnabled = value;
}

export interface MemberReceiptWatermark {
  account: string;
  deliveredSeq: number;
  /** Null when read receipts are hidden (reciprocal opt-out): show delivered only. */
  seenSeq: number | null;
  updatedAt: string;
}

type TopicReceiptsMap = Record<string, MemberReceiptWatermark>;

const receiptsByTopic = new Map<string, TopicReceiptsMap>();
const EMPTY_RECEIPTS: TopicReceiptsMap = {};
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeReceipts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTopicReceipts(topicId: string | null | undefined): TopicReceiptsMap {
  if (!topicId) return EMPTY_RECEIPTS;
  return receiptsByTopic.get(topicId) ?? EMPTY_RECEIPTS;
}

export function useTopicReceipts(topicId: string | null | undefined): TopicReceiptsMap {
  return useSyncExternalStore(
    subscribeReceipts,
    () => getTopicReceipts(topicId),
    () => EMPTY_RECEIPTS,
  );
}

function mergeWatermark(
  current: MemberReceiptWatermark | undefined,
  next: MemberReceiptWatermark,
): MemberReceiptWatermark {
  if (!current) return next;
  // seenSeq is authoritative per update: null means hidden now (sender or viewer opted out),
  // so it replaces any earlier seen watermark instead of being maxed.
  const newer = next.updatedAt >= current.updatedAt;
  const seenSeq = newer
    ? next.seenSeq
    : next.seenSeq === null || current.seenSeq === null
      ? current.seenSeq
      : Math.max(current.seenSeq, next.seenSeq);
  return {
    account: next.account,
    deliveredSeq: Math.max(current.deliveredSeq, next.deliveredSeq),
    seenSeq,
    updatedAt: newer ? next.updatedAt : current.updatedAt,
  };
}

export function setConversationReceipts(topicId: string, receipts: readonly ConversationReceipt[]): void {
  if (!topicId) return;
  const existing = receiptsByTopic.get(topicId) ?? {};
  const next: TopicReceiptsMap = { ...existing };
  for (const row of receipts) {
    next[row.account] = mergeWatermark(next[row.account], {
      account: row.account,
      deliveredSeq: row.deliveredSeq,
      seenSeq: row.seenSeq,
      updatedAt: row.updatedAt,
    });
  }
  receiptsByTopic.set(topicId, next);
  emit();
}

export function applyReceiptEvent(event: WsReceiptEvent): void {
  if (!event.topicId) return;
  const existing = receiptsByTopic.get(event.topicId) ?? {};
  const next: TopicReceiptsMap = {
    ...existing,
    [event.account]: mergeWatermark(existing[event.account], {
      account: event.account,
      deliveredSeq: event.deliveredSeq,
      seenSeq: event.seenSeq,
      updatedAt: event.updatedAt,
    }),
  };
  receiptsByTopic.set(event.topicId, next);
  emit();
}

/** Drop receipt state for topics that are no longer accessible (left/kicked community). */
export function dropTopicReceipts(topicIds: readonly string[]): void {
  let changed = false;
  for (const topicId of topicIds) {
    if (receiptsByTopic.delete(topicId)) changed = true;
  }
  if (changed) emit();
}

export function clearReceiptsStore(): void {
  receiptsByTopic.clear();
  emit();
}

export function seenByForMessage(
  message: Pick<ChatBubble, "sequence" | "seenBy">,
  topicId: string | null | undefined,
  myAccountId: string | null | undefined,
  allowedMembers?: readonly string[] | null,
): string[] {
  const allowed = allowedMembers ? new Set(allowedMembers) : null;
  const seen = new Set<string>();
  for (const acc of message.seenBy ?? []) {
    if (myAccountId && acc === myAccountId) continue;
    if (allowed && !allowed.has(acc)) continue;
    seen.add(acc);
  }
  const seq = message.sequence;
  if (topicId && typeof seq === "number" && seq > 0) {
    const map = getTopicReceipts(topicId);
    for (const row of Object.values(map)) {
      if (myAccountId && row.account === myAccountId) continue;
      if (allowed && !allowed.has(row.account)) continue;
      if (row.seenSeq !== null && row.seenSeq >= seq) seen.add(row.account);
    }
  }
  return [...seen];
}

export type ReceiptVisualState = "none" | "delivered" | "seen";

export function resolveReceiptState(
  message: Pick<
    ChatBubble,
    "sending" | "waitingWallet" | "sendFailed" | "pending" | "delivered" | "seenBy" | "sequence"
  >,
  options: {
    mine: boolean;
    isGroup?: boolean;
    otherMemberCount?: number;
    topicId?: string | null;
    myAccountId?: string | null;
    allowedMembers?: readonly string[] | null;
    enabled?: boolean;
  },
): ReceiptVisualState {
  const enabled = options.enabled ?? readReceiptsEnabled();
  if (!enabled || !options.mine) return "none";
  if (message.sending || message.waitingWallet || message.sendFailed || message.pending) return "none";

  const seenAccounts = seenByForMessage(message, options.topicId, options.myAccountId, options.allowedMembers);
  const seenCount = seenAccounts.length;

  let peerDelivered = Boolean(message.delivered);
  const seq = message.sequence;
  if (!peerDelivered && options.topicId && typeof seq === "number" && seq > 0) {
    const map = getTopicReceipts(options.topicId);
    const allowed = options.allowedMembers ? new Set(options.allowedMembers) : null;
    for (const row of Object.values(map)) {
      if (options.myAccountId && row.account === options.myAccountId) continue;
      if (allowed && !allowed.has(row.account)) continue;
      if (row.deliveredSeq >= seq) {
        peerDelivered = true;
        break;
      }
    }
  }

  if (options.isGroup) {
    const others = options.otherMemberCount ?? 0;
    if (others > 0 && seenCount >= others) return "seen";
    return peerDelivered || seenCount > 0 ? "delivered" : "none";
  }
  if (seenCount > 0) return "seen";
  return peerDelivered ? "delivered" : "none";
}
