import type { ChatBubble } from "./chat-service.js";

/** Canonical message type used across thread views and context menus. */
export type Message = ChatBubble;

/**
 * Callback interface exposed by the thread/bubble layer so message context
 * menus (e.g. MessageContextMenu) plug directly into edit, delete,
 * multi-select, and message info flows.
 */
export interface MessageActionCallbacks {
  onEdit(msg: Message): void;
  onDelete(msgs: Message[]): void;
  onSelectMultiple(msg: Message): void;
  onInfo(msg: Message): void;
}

/**
 * True iff every selected message was sent by `currentAccountId` and is not
 * already deleted or a system event, so "Delete N for everyone" is allowed.
 */
export function canDeleteAllForEveryone(
  msgs: readonly Message[],
  currentAccountId: string | null | undefined,
): boolean {
  if (!currentAccountId || msgs.length === 0) return false;
  return msgs.every(
    (msg) => msg.from === currentAccountId && !msg.deleted && !msg.systemEvent,
  );
}
