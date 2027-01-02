import type { AccountId } from "@gram/protocol";
import type { ChatBubble, MessageEditRevision, MessageReaction } from "./chat-service.js";

export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

const LEGACY_MESSAGE_UX_KEY = "gram-message-ux";
const MESSAGE_UX_PREFIX = "gram-message-ux:";

export interface MessageUxRecord {
  deleted?: boolean;
  deletedAt?: string;
  deletedBy?: AccountId;
  deletedScope?: "everyone" | "me";
  text?: string;
  editedAt?: string;
  editRev?: number;
  editHistory?: MessageEditRevision[];
  reactions?: MessageReaction[];
}

export type MessageUxThread = Record<string, MessageUxRecord>;
export type MessageUxStore = Record<string, MessageUxThread>;
type LegacyAccountMessageUxStore = Record<string, MessageUxStore>;

export function messageUxStorageKey(accountId: string): string {
  return `${MESSAGE_UX_PREFIX}${accountId}`;
}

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

/**
 * In-place placeholder copy for a deleted message.
 * Keeps own/delete-for-me as "🚫 You deleted this message" and others' as
 * "This message was deleted".
 */
export function deletedPlaceholderCopy(
  message: Pick<ChatBubble, "from" | "deletedBy" | "deletedScope">,
  currentAccountId?: string | null,
): string {
  if (
    message.deletedScope === "me" ||
    (currentAccountId &&
      (message.from === currentAccountId || message.deletedBy === currentAccountId))
  ) {
    return "🚫 You deleted this message";
  }
  return "This message was deleted";
}

export function tombstoneCopy(accountId: string, currentAccountId?: string | null): string {
  if (currentAccountId && accountId === currentAccountId) {
    return "🚫 You deleted this message";
  }
  return "This message was deleted";
}

export function readMessageUx(accountId: string): MessageUxStore {
  try {
    const perAccount = localStorage.getItem(messageUxStorageKey(accountId));
    if (perAccount) {
      const parsed = JSON.parse(perAccount) as MessageUxStore;
      return parsed && typeof parsed === "object" ? parsed : {};
    }
    const legacyRaw = localStorage.getItem(LEGACY_MESSAGE_UX_KEY);
    if (!legacyRaw) return {};
    const parsed = JSON.parse(legacyRaw) as LegacyAccountMessageUxStore;
    return parsed[accountId] ?? {};
  } catch {
    return {};
  }
}

export function writeMessageUx(accountId: string, store: MessageUxStore): void {
  localStorage.setItem(messageUxStorageKey(accountId), JSON.stringify(store));
}

export function clearMessageUx(accountId: string): void {
  localStorage.removeItem(messageUxStorageKey(accountId));
  try {
    const legacyRaw = localStorage.getItem(LEGACY_MESSAGE_UX_KEY);
    if (!legacyRaw) return;
    const parsed = JSON.parse(legacyRaw) as LegacyAccountMessageUxStore;
    if (accountId in parsed) {
      delete parsed[accountId];
      if (Object.keys(parsed).length === 0) {
        localStorage.removeItem(LEGACY_MESSAGE_UX_KEY);
      } else {
        localStorage.setItem(LEGACY_MESSAGE_UX_KEY, JSON.stringify(parsed));
      }
    }
  } catch {
    // Ignore malformed legacy storage.
  }
}

export function purgeDeletedBubble(
  bubble: ChatBubble,
  meta: { deletedAt: string; deletedBy: AccountId; deletedScope: "everyone" | "me" },
): ChatBubble {
  const clean: ChatBubble = {
    from: bubble.from,
    ...(bubble.id ? { id: bubble.id } : {}),
    ...(bubble.sentAt ? { sentAt: bubble.sentAt } : {}),
    ...(bubble.consensusTimestamp ? { consensusTimestamp: bubble.consensusTimestamp } : {}),
    deleted: true,
    deletedAt: meta.deletedAt,
    deletedBy: meta.deletedBy,
    deletedScope: meta.deletedScope,
  };
  return clean;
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
    const record =
      thread[messageKey(stamped)] ??
      thread[messageKey(bubble)] ??
      (stamped.consensusTimestamp ? thread[`ts:${stamped.consensusTimestamp}`] : undefined);
    if (stamped.deleted || record?.deleted) {
      return purgeDeletedBubble(stamped, {
        deletedAt: record?.deletedAt ?? stamped.deletedAt ?? new Date().toISOString(),
        deletedBy: record?.deletedBy ?? stamped.deletedBy ?? stamped.from,
        deletedScope: record?.deletedScope ?? stamped.deletedScope ?? "everyone",
      });
    }
    if (!record) return stamped;
    const recordRev = record.editRev ?? 0;
    const bubbleRev = stamped.editRev ?? 0;
    const useRecordEdit = recordRev > bubbleRev && typeof record.text === "string";
    const mergedHistory =
      (record.editHistory?.length ?? 0) >= (stamped.editHistory?.length ?? 0)
        ? record.editHistory
        : stamped.editHistory;
    return {
      ...stamped,
      ...(useRecordEdit
        ? {
            text: record.text,
            editedAt: record.editedAt ?? stamped.editedAt,
            editRev: recordRev,
          }
        : {}),
      ...(mergedHistory ? { editHistory: mergedHistory } : {}),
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
  const sanitized: MessageUxRecord = record.deleted
    ? {
        deleted: true,
        deletedAt: record.deletedAt,
        deletedBy: record.deletedBy,
        deletedScope: record.deletedScope,
      }
    : record;
  thread[messageKey(message)] = sanitized;
  if (message.consensusTimestamp && message.id && message.id !== `ts:${message.consensusTimestamp}`) {
    // Also remove any stale ts: entry when deleting so old edit history cannot linger.
    if (record.deleted) delete thread[`ts:${message.consensusTimestamp}`];
  }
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
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
