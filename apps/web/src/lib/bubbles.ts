import type { ChatBubble } from "./chat-service.js";
import { purgeDeletedBubble } from "./message-ux.js";

function mergeTwoBubbles(existing: ChatBubble, incoming: ChatBubble): ChatBubble {
  if (existing.deleted || incoming.deleted) {
    return purgeDeletedBubble(
      {
        ...existing,
        id: existing.id ?? incoming.id,
        sentAt: existing.sentAt ?? incoming.sentAt,
        consensusTimestamp: existing.consensusTimestamp ?? incoming.consensusTimestamp,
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
  return {
    ...incoming,
    id: existing.id ?? incoming.id,
    sentAt: existing.sentAt ?? incoming.sentAt,
    consensusTimestamp: existing.consensusTimestamp ?? incoming.consensusTimestamp,
    ...(incoming.sequence !== undefined || existing.sequence !== undefined
      ? { sequence: incoming.sequence ?? existing.sequence }
      : {}),
    text: takeIncomingEdit ? incoming.text : (existing.text ?? incoming.text),
    editedAt: takeIncomingEdit ? incoming.editedAt : (existing.editedAt ?? incoming.editedAt),
    editRev: Math.max(existingRev, incomingRev) || undefined,
    ...(editHistory ? { editHistory } : {}),
    reactions: existing.reactions ?? incoming.reactions,
    ...(incoming.paymentRequest || existing.paymentRequest
      ? { paymentRequest: incoming.paymentRequest ?? existing.paymentRequest }
      : {}),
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
    const byTs = bubble.consensusTimestamp
      ? next.findIndex(
          (item) =>
            item.consensusTimestamp && item.consensusTimestamp === bubble.consensusTimestamp,
        )
      : -1;
    if (byTs >= 0) {
      next[byTs] = mergeTwoBubbles(next[byTs]!, bubble);
      continue;
    }
    const optimistic = next.findIndex(
      (item) =>
        !item.consensusTimestamp &&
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
  return next;
}
