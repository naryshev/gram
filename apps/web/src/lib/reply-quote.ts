import { useSyncExternalStore } from "react";
import type { ChatBubble } from "../lib/chat-service.js";

/**
 * Minimal UI-only reply-quote state. The composer has no reply-to state yet, so the
 * thread shows a quote banner above it. Swap for the composer reply state when it exists.
 */
export interface ReplyQuote {
  threadKey: string;
  message: ChatBubble;
}

let current: ReplyQuote | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function setReplyQuote(threadKey: string, message: ChatBubble): void {
  current = { threadKey, message };
  emit();
}

export function clearReplyQuote(): void {
  if (!current) return;
  current = null;
  emit();
}

export function useReplyQuote(threadKey: string): ReplyQuote | null {
  const value = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
  return value && value.threadKey === threadKey ? value : null;
}
