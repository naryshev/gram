import { create } from "zustand";
import type { AccountId } from "@gram/protocol";
import type { WalletProfile } from "../lib/profile.js";
import type { WalletSession } from "../adapters/interfaces.js";
import type { ChatBubble } from "../lib/chat-service.js";
import { mergeChatBubbles } from "../lib/bubbles.js";
import {
  applyMessageUx,
  messageKey,
  persistMessageUx,
  stampChatBubble,
  toggleReactionList,
} from "../lib/message-ux.js";

export function groupThreadKey(groupId: string): string {
  return `group:${groupId}`;
}

interface SessionState {
  session: WalletSession | null;
  profiles: Record<string, WalletProfile | null>;
  threads: Record<string, ChatBubble[]>;
  setSession(session: WalletSession | null): void;
  setProfile(accountId: string, profile: WalletProfile | null): void;
  openThread(peer: AccountId): void;
  setThread(peer: AccountId, messages: ChatBubble[]): void;
  appendMessage(peer: AccountId, message: ChatBubble): void;
  mergeThread(peer: AccountId, messages: ChatBubble[]): void;
  deleteMessage(peer: AccountId, message: ChatBubble): void;
  toggleReaction(peer: AccountId, message: ChatBubble, emoji: string): void;
  reset(): void;
}

function hydrate(peer: string, messages: ChatBubble[], accountId: string | undefined): ChatBubble[] {
  const stamped = messages.map(stampChatBubble);
  return accountId ? applyMessageUx(accountId, peer, stamped) : stamped;
}

export const useSession = create<SessionState>((set, get) => ({
  session: null,
  profiles: {},
  threads: {},
  setSession(session) {
    set({ session });
  },
  setProfile(accountId, profile) {
    set((state) => ({ profiles: { ...state.profiles, [accountId]: profile } }));
  },
  openThread(peer) {
    set((state) => ({
      threads: state.threads[peer] ? state.threads : { ...state.threads, [peer]: [] },
    }));
  },
  setThread(peer, messages) {
    const accountId = get().session?.accountId;
    set((state) => ({ threads: { ...state.threads, [peer]: hydrate(peer, messages, accountId) } }));
  },
  appendMessage(peer, message) {
    const accountId = get().session?.accountId;
    const stamped = stampChatBubble(message);
    const next = accountId ? applyMessageUx(accountId, peer, [stamped])[0] ?? stamped : stamped;
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: [...(state.threads[peer] ?? []), next],
      },
    }));
  },
  mergeThread(peer, messages) {
    const accountId = get().session?.accountId;
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: hydrate(peer, mergeChatBubbles(state.threads[peer] ?? [], messages), accountId),
      },
    }));
  },
  deleteMessage(peer, message) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const deletedAt = new Date().toISOString();
    const key = messageKey(message);
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: (state.threads[peer] ?? []).map((item) =>
          messageKey(item) === key
            ? { ...item, deleted: true, deletedAt, deletedBy: accountId }
            : item,
        ),
      },
    }));
    persistMessageUx(accountId, peer, message, {
      deleted: true,
      deletedAt,
      deletedBy: accountId,
      reactions: message.reactions,
    });
  },
  toggleReaction(peer, message, emoji) {
    const accountId = get().session?.accountId;
    if (!accountId || message.deleted) return;
    const reactions = toggleReactionList(message.reactions, emoji, accountId);
    const key = messageKey(message);
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: (state.threads[peer] ?? []).map((item) =>
          messageKey(item) === key ? { ...item, reactions } : item,
        ),
      },
    }));
    persistMessageUx(accountId, peer, message, {
      deleted: message.deleted,
      deletedAt: message.deletedAt,
      deletedBy: message.deletedBy,
      reactions,
    });
  },
  reset() {
    set({ session: null, profiles: {}, threads: {} });
  },
}));
