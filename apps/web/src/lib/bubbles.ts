import type { ChatBubble } from "./chat-service.js";
import { purgeDeletedBubble } from "./message-ux.js";

const MAX_TS_SECONDS_DIGITS = 20;

function parseConsensusTs(ts: string | undefined): [bigint, bigint] | null {
  if (!ts) return null;
  const parts = ts.split(".");
  if (parts.length === 0 || parts.length > 2) return null;
  const secStr = parts[0]!;
  if (secStr.length === 0 || secStr.length > MAX_TS_SECONDS_DIGITS || !/^\d+$/.test(secStr)) {
    return null;
  }
  const sec = BigInt(secStr);
  const nanoRaw = parts[1] ?? "0";
  if (!/^\d+$/.test(nanoRaw)) return null;
  const nano = BigInt(nanoRaw.padEnd(9, "0").slice(0, 9));
  return [sec, nano];
}

export function sameBubbleBySequence(a: ChatBubble, b: ChatBubble): boolean {
  if (typeof a.sequence !== "number" || typeof b.sequence !== "number") return false;
  if (a.sequence !== b.sequence) return false;
  if (!a.topicId || !b.topicId || a.topicId !== b.topicId) return false;
  if (a.id && b.id && a.id !== b.id) return false;
  if (a.from !== b.from) return false;
  if (
    a.consensusTimestamp &&
    b.consensusTimestamp &&
    a.consensusTimestamp !== b.consensusTimestamp
  ) {
    return false;
  }
  return true;
}

function compareCommitted(a: ChatBubble, b: ChatBubble): number {
  const sameTopic = !a.topicId || !b.topicId || a.topicId === b.topicId;
  if (sameTopic && typeof a.sequence === "number" && typeof b.sequence === "number" && a.sequence !== b.sequence) {
    return a.sequence - b.sequence;
  }
  const ta = parseConsensusTs(a.consensusTimestamp);
  const tb = parseConsensusTs(b.consensusTimestamp);
  if (ta && tb) {
    if (ta[0] !== tb[0]) return ta[0] < tb[0] ? -1 : 1;
    if (ta[1] !== tb[1]) return ta[1] < tb[1] ? -1 : 1;
  }
  return 0;
}

function isCommitted(bubble: ChatBubble): boolean {
  return typeof bubble.sequence === "number" || Boolean(bubble.consensusTimestamp);
}

/**
 * Deterministically orders bubbles: committed messages in canonical
 * (topic sequence, consensusTimestamp) order, followed by uncommitted optimistic
 * messages in their original order. Preserves relative order on ties.
 */
export function sortChatBubbles(bubbles: readonly ChatBubble[]): ChatBubble[] {
  if (bubbles.length <= 1) return [...bubbles];
  const indexed = bubbles.map((bubble, index) => ({ bubble, index, committed: isCommitted(bubble) }));
  indexed.sort((a, b) => {
    if (a.committed !== b.committed) return a.committed ? -1 : 1;
    if (a.committed && b.committed) {
      const cmp = compareCommitted(a.bubble, b.bubble);
      if (cmp !== 0) return cmp;
    }
    return a.index - b.index;
  });
  return indexed.map((entry) => entry.bubble);
}

function mergeTwoBubbles(existing: ChatBubble, incoming: ChatBubble): ChatBubble {
  if (existing.deleted || incoming.deleted) {
    return purgeDeletedBubble(
      {
        ...existing,
        id: existing.id ?? incoming.id,
        sentAt: existing.sentAt ?? incoming.sentAt,
        consensusTimestamp: existing.consensusTimestamp ?? incoming.consensusTimestamp,
        ...(incoming.sequence !== undefined || existing.sequence !== undefined
          ? { sequence: incoming.sequence ?? existing.sequence }
          : {}),
        ...(incoming.topicId ?? existing.topicId
          ? { topicId: incoming.topicId ?? existing.topicId }
          : {}),
      },
      {
        deletedAt: existing.deletedAt ?? incoming.deletedAt ?? new Date().toISOString(),
        deletedBy: existing.deletedBy ?? incoming.deletedBy ?? existing.from,
        deletedScope: existing.deletedScope ?? incoming.deletedScope ?? "everyone",
      },
    );
  }
  const existingRev = existing.editRev ?? 0;
  const incomingRev = incoming.editRev ?? 0;
  const takeIncomingEdit = incomingRev > existingRev;
  const editHistory =
    (incoming.editHistory?.length ?? 0) > (existing.editHistory?.length ?? 0)
      ? incoming.editHistory
      : existing.editHistory;
  const stillPending = Boolean(existing.pending) && Boolean(incoming.pending);
  const committed = isCommitted(existing) || isCommitted(incoming);
  return {
    ...incoming,
    id: existing.id ?? incoming.id,
    sentAt: existing.sentAt ?? incoming.sentAt,
    consensusTimestamp: existing.consensusTimestamp ?? incoming.consensusTimestamp,
    ...(incoming.sequence !== undefined || existing.sequence !== undefined
      ? { sequence: incoming.sequence ?? existing.sequence }
      : {}),
    ...(incoming.topicId ?? existing.topicId
      ? { topicId: incoming.topicId ?? existing.topicId }
      : {}),
    ...(existing.delivered || incoming.delivered ? { delivered: true } : {}),
    ...(committed ? { sending: false, waitingWallet: false, sendFailed: false } : {}),
    text: takeIncomingEdit ? incoming.text : (existing.text ?? incoming.text),
    editedAt: takeIncomingEdit ? incoming.editedAt : (existing.editedAt ?? incoming.editedAt),
    editRev: Math.max(existingRev, incomingRev) || undefined,
    ...(editHistory ? { editHistory } : {}),
    reactions: existing.reactions ?? incoming.reactions,
    pending: stillPending,
  };
}

export function mergeChatBubbles(previous: ChatBubble[], loaded: ChatBubble[]): ChatBubble[] {
  const next = [...previous];
  for (const bubble of loaded) {
    const byId = bubble.id ? next.findIndex((item) => item.id && item.id === bubble.id) : -1;
    if (byId >= 0) {
      next[byId] = mergeTwoBubbles(next[byId]!, bubble);
      continue;
    }
    const bySeq =
      typeof bubble.sequence === "number"
        ? next.findIndex((item) => sameBubbleBySequence(item, bubble))
        : -1;
    if (bySeq >= 0) {
      next[bySeq] = mergeTwoBubbles(next[bySeq]!, bubble);
      continue;
    }
    const byTs = bubble.consensusTimestamp
      ? next.findIndex(
          (item) =>
            item.consensusTimestamp &&
            item.consensusTimestamp === bubble.consensusTimestamp &&
            (!bubble.id || !item.id || item.id === bubble.id) &&
            item.from === bubble.from,
        )
      : -1;
    if (byTs >= 0) {
      next[byTs] = mergeTwoBubbles(next[byTs]!, bubble);
      continue;
    }
    const optimistic = next.findIndex(
      (item) =>
        !item.consensusTimestamp &&
        item.sequence === undefined &&
        item.from === bubble.from &&
        item.text === bubble.text &&
        Boolean(item.attachment) === Boolean(bubble.attachment),
    );
    if (optimistic >= 0) {
      next[optimistic] = mergeTwoBubbles(next[optimistic]!, bubble);
      continue;
    }
    next.push(bubble);
  }
  return sortChatBubbles(next);
}
