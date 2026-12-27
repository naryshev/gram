import type { ChatBubble } from "./chat-service.js";

export function mergeChatBubbles(previous: ChatBubble[], loaded: ChatBubble[]): ChatBubble[] {
  const next = [...previous];
  for (const bubble of loaded) {
    const duplicate = next.some(
      (item) =>
        item.consensusTimestamp &&
        bubble.consensusTimestamp &&
        item.consensusTimestamp === bubble.consensusTimestamp,
    );
    if (duplicate) continue;
    const optimistic = next.findIndex(
      (item) =>
        !item.consensusTimestamp &&
        item.from === bubble.from &&
        item.text === bubble.text &&
        Boolean(item.attachment) === Boolean(bubble.attachment),
    );
    if (optimistic >= 0) {
      const previous = next[optimistic];
      next[optimistic] = {
        ...bubble,
        id: previous?.id ?? bubble.id,
        sentAt: previous?.sentAt ?? bubble.sentAt,
        deleted: previous?.deleted ?? bubble.deleted,
        deletedAt: previous?.deletedAt ?? bubble.deletedAt,
        deletedBy: previous?.deletedBy ?? bubble.deletedBy,
        reactions: previous?.reactions ?? bubble.reactions,
      };
      continue;
    }
    next.push(bubble);
  }
  return next;
}
