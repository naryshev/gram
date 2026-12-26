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
      next[optimistic] = bubble;
      continue;
    }
    next.push(bubble);
  }
  return next;
}
