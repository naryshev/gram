import type { AccountId } from "@gram/protocol";
import type { ChatBubble, MessageReaction } from "./chat-service.js";

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

const MESSAGE_UX_KEY = "gram-message-ux";

export interface MessageUxRecord {
  deleted?: boolean;
  deletedAt?: string;
  deletedBy?: AccountId;
  reactions?: MessageReaction[];
}

export type MessageUxThread = Record<string, MessageUxRecord>;
export type MessageUxStore = Record<string, MessageUxThread>;
type AccountMessageUxStore = Record<string, MessageUxStore>;

export function messageKey(message: ChatBubble): string {
  if (message.id) return message.id;
  if (message.consensusTimestamp) return `ts:${message.consensusTimestamp}`;
  return [
    message.from,
    message.text ?? "",
    message.amount ?? "",
    message.attachment?.id ?? "",
    message.sentAt ?? "",
  ].join("|");
}

export function stampChatBubble(message: ChatBubble): ChatBubble {
  return {
    ...message,
    id:
      message.id ??
      (message.consensusTimestamp ? `ts:${message.consensusTimestamp}` : createMessageId()),
    sentAt: message.sentAt ?? sentAtFromBubble(message),
  };
}

export function sentAtFromBubble(message: ChatBubble): string {
  if (message.sentAt) return message.sentAt;
  if (message.consensusTimestamp) {
    const seconds = Number(message.consensusTimestamp.split(".")[0]);
    if (Number.isFinite(seconds) && seconds > 0) return new Date(seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

export function formatMessageClock(isoOrStamp: string | undefined): string {
  if (!isoOrStamp) return "";
  const date = isoOrStamp.includes("T")
    ? new Date(isoOrStamp)
    : new Date(Number(isoOrStamp.split(".")[0]) * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function tombstoneCopy(accountId: string): string {
  return `${accountId} deleted a message`;
}

export function readMessageUx(accountId: string): MessageUxStore {
  try {
    const raw = localStorage.getItem(MESSAGE_UX_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as AccountMessageUxStore;
    return parsed[accountId] ?? {};
  } catch {
    return {};
  }
}

export function writeMessageUx(accountId: string, store: MessageUxStore): void {
  let all: AccountMessageUxStore = {};
  try {
    const raw = localStorage.getItem(MESSAGE_UX_KEY);
    if (raw) all = JSON.parse(raw) as AccountMessageUxStore;
  } catch {
    all = {};
  }
  all[accountId] = store;
  localStorage.setItem(MESSAGE_UX_KEY, JSON.stringify(all));
}

export function applyMessageUx(
  accountId: string,
  threadKey: string,
  bubbles: ChatBubble[],
  store: MessageUxStore = readMessageUx(accountId),
): ChatBubble[] {
  const thread = store[threadKey] ?? {};
  return bubbles.map((bubble) => {
    const stamped = stampChatBubble(bubble);
    const record = thread[messageKey(stamped)] ?? thread[messageKey(bubble)];
    if (!record) return stamped;
    return {
      ...stamped,
      deleted: record.deleted ?? stamped.deleted,
      deletedAt: record.deletedAt ?? stamped.deletedAt,
      deletedBy: record.deletedBy ?? stamped.deletedBy,
      reactions: record.reactions ?? stamped.reactions,
    };
  });
}

export function persistMessageUx(
  accountId: string,
  threadKey: string,
  message: ChatBubble,
  record: MessageUxRecord,
): void {
  const store = readMessageUx(accountId);
  const thread = { ...(store[threadKey] ?? {}) };
  thread[messageKey(message)] = record;
  writeMessageUx(accountId, { ...store, [threadKey]: thread });
}

export function toggleReactionList(
  reactions: MessageReaction[] | undefined,
  emoji: string,
  accountId: AccountId,
): MessageReaction[] {
  const current = reactions ?? [];
  const already = current.some(
    (reaction) => reaction.emoji === emoji && reaction.accounts.includes(accountId),
  );
  const withoutSelf = current
    .map((reaction) => ({
      ...reaction,
      accounts: reaction.accounts.filter((account) => account !== accountId),
    }))
    .filter((reaction) => reaction.accounts.length > 0);
  if (already) return withoutSelf;
  const existing = withoutSelf.find((reaction) => reaction.emoji === emoji);
  if (existing) {
    return withoutSelf.map((reaction) =>
      reaction.emoji === emoji
        ? { ...reaction, accounts: [...reaction.accounts, accountId] }
        : reaction,
    );
  }
  return [...withoutSelf, { emoji, accounts: [accountId] }];
}

function createMessageId(): string {
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
