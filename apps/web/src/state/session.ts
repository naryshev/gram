import { create } from "zustand";
import type { FriendRequestsListResponse } from "@gram/api-client";
import type { AccountId } from "@gram/protocol";
import { EMPTY_FRIEND_REQUESTS } from "../lib/friends.js";
import type { WalletProfile } from "../lib/profile.js";
import type { WalletSession } from "../adapters/interfaces.js";
import type { ChatBubble, ThreadActivity } from "../lib/chat-service.js";
import type { GroupRecord } from "../lib/groups.js";
import { useShell } from "./shell.js";
import { mergeChatBubbles } from "../lib/bubbles.js";
import {
  createGroupSystemEventBubble,
  persistGroupSettings,
  persistGroupSystemEvent,
  readGroupSettings,
  readGroupSystemEvents,
  type GroupSettingsRecord,
  type GroupSettingsStore,
  type GroupSystemEventKind,
} from "../lib/group-settings.js";
import {
  applyMessageUx,
  messageKey,
  persistMessageUx,
  stampChatBubble,
  toggleReactionList,
} from "../lib/message-ux.js";
import {
  readThreadPrefs,
  updateThreadPrefs,
  type ThreadPrefsStore,
} from "../lib/thread-prefs.js";

export function groupThreadKey(groupId: string): string {
  return `group:${groupId}`;
}

export interface GroupSettingsEventInput {
  kind: GroupSystemEventKind;
  value?: string;
}

interface SessionState {
  session: WalletSession | null;
  profiles: Record<string, WalletProfile | null>;
  threads: Record<string, ChatBubble[]>;
  threadActivity: Record<string, ThreadActivity>;
  threadPrefs: ThreadPrefsStore;
  groupSettings: GroupSettingsStore;
  groups: GroupRecord[];
  friendRequests: FriendRequestsListResponse;
  setSession(session: WalletSession | null): void;
  setGroups(groups: GroupRecord[]): void;
  setThreadActivity(activity: Record<string, ThreadActivity>): void;
  setFriendRequests(friendRequests: FriendRequestsListResponse): void;
  setProfile(accountId: string, profile: WalletProfile | null): void;
  openThread(peer: AccountId): void;
  setThread(peer: AccountId, messages: ChatBubble[]): void;
  appendMessage(peer: AccountId, message: ChatBubble): void;
  mergeThread(peer: AccountId, messages: ChatBubble[]): void;
  deleteMessage(peer: AccountId, message: ChatBubble): void;
  toggleReaction(peer: AccountId, message: ChatBubble, emoji: string): void;
  setThreadMuted(threadKey: string, muted: boolean): void;
  setThreadMarkedUnread(threadKey: string, markedUnread: boolean): void;
  deleteThread(threadKey: string): void;
  updateGroupSettings(
    groupId: string,
    patch: Partial<GroupSettingsRecord>,
    events?: GroupSettingsEventInput[],
  ): void;
  reset(): void;
}

function hydrate(peer: string, messages: ChatBubble[], accountId: string | undefined): ChatBubble[] {
  let merged = messages.map(stampChatBubble);
  if (accountId && peer.startsWith("group:")) {
    const persistedEvents = readGroupSystemEvents(accountId, peer);
    if (persistedEvents.length > 0) {
      const existingIds = new Set(merged.map((item) => item.id).filter(Boolean));
      const missing = persistedEvents.filter((ev) => !ev.id || !existingIds.has(ev.id));
      if (missing.length > 0) {
        merged = [...merged, ...missing.map(stampChatBubble)];
      }
    }
  }
  return accountId ? applyMessageUx(accountId, peer, merged) : merged;
}

export const useSession = create<SessionState>((set, get) => ({
  session: null,
  profiles: {},
  threads: {},
  threadActivity: {},
  threadPrefs: {},
  groupSettings: {},
  groups: [],
  friendRequests: EMPTY_FRIEND_REQUESTS,
  setSession(session) {
    const prevAccount = get().session?.accountId ?? null;
    const nextAccount = session?.accountId ?? null;
    set({
      session,
      threadPrefs: session ? readThreadPrefs(session.accountId) : {},
      groupSettings: session ? readGroupSettings(session.accountId) : {},
      ...(prevAccount !== nextAccount
        ? { threads: {}, threadActivity: {}, groups: [], friendRequests: EMPTY_FRIEND_REQUESTS }
        : {}),
    });
  },
  setGroups(groups) {
    if (!get().session) {
      set({ groups: [] });
      return;
    }
    set({ groups: [...groups], groupSettings: readGroupSettings(get().session!.accountId) });
  },
  setThreadActivity(activity) {
    if (!get().session) {
      set({ threadActivity: {} });
      return;
    }
    set({ threadActivity: { ...activity } });
  },
  setFriendRequests(friendRequests) {
    if (!get().session) {
      set({ friendRequests: EMPTY_FRIEND_REQUESTS });
      return;
    }
    set({ friendRequests });
  },
  setProfile(accountId, profile) {
    if (!get().session) return;
    set((state) => ({ profiles: { ...state.profiles, [accountId]: profile } }));
  },
  openThread(peer) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const wasDeleted = Boolean(get().threadPrefs[peer]?.deleted);
    const nextPrefs =
      accountId && wasDeleted ? updateThreadPrefs(accountId, peer, { deleted: false }) : null;
    set((state) => ({
      threads: state.threads[peer] ? state.threads : { ...state.threads, [peer]: [] },
      ...(nextPrefs ? { threadPrefs: nextPrefs } : {}),
    }));
  },
  setThread(peer, messages) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    set((state) => ({ threads: { ...state.threads, [peer]: hydrate(peer, messages, accountId) } }));
  },
  appendMessage(peer, message) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const stamped = stampChatBubble(message);
    const next = accountId ? (applyMessageUx(accountId, peer, [stamped])[0] ?? stamped) : stamped;
    const wasDeleted = Boolean(get().threadPrefs[peer]?.deleted);
    const nextPrefs =
      accountId && wasDeleted ? updateThreadPrefs(accountId, peer, { deleted: false }) : null;
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: [...(state.threads[peer] ?? []), next],
      },
      ...(nextPrefs ? { threadPrefs: nextPrefs } : {}),
    }));
  },
  mergeThread(peer, messages) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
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
    if (!accountId || message.deleted || message.systemEvent) return;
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
  setThreadMuted(threadKey, muted) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const nextPrefs = updateThreadPrefs(accountId, threadKey, { muted });
    set({ threadPrefs: nextPrefs });
  },
  setThreadMarkedUnread(threadKey, markedUnread) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const naturalPeerMessages = (get().threads[threadKey] ?? []).filter(
      (message) => message.from !== accountId && !message.systemEvent,
    ).length;
    const nextPrefs = updateThreadPrefs(accountId, threadKey, {
      markedUnread,
      readUpTo: markedUnread ? undefined : naturalPeerMessages,
    });
    set({ threadPrefs: nextPrefs });
  },
  deleteThread(threadKey) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const nextPrefs = updateThreadPrefs(accountId, threadKey, {
      deleted: true,
      markedUnread: false,
    });
    set((state) => {
      const nextThreads = { ...state.threads };
      delete nextThreads[threadKey];
      return { threads: nextThreads, threadPrefs: nextPrefs };
    });
  },
  updateGroupSettings(groupId, patch, events = []) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const nextSettings = persistGroupSettings(accountId, groupId, patch);
    const threadKey = groupThreadKey(groupId);
    const newBubbles: ChatBubble[] = events.map((ev) => {
      const bubble = createGroupSystemEventBubble(accountId, ev.kind, ev.value);
      persistGroupSystemEvent(accountId, threadKey, bubble);
      return bubble;
    });
    set((state) => ({
      groupSettings: nextSettings,
      ...(newBubbles.length > 0
        ? {
            threads: {
              ...state.threads,
              [threadKey]: [...(state.threads[threadKey] ?? []), ...newBubbles],
            },
          }
        : {}),
    }));
  },
  reset() {
    set({
      session: null,
      profiles: {},
      threads: {},
      threadActivity: {},
      threadPrefs: {},
      groupSettings: {},
      groups: [],
      friendRequests: EMPTY_FRIEND_REQUESTS,
    });
    useShell.getState().reset();
  },
}));
