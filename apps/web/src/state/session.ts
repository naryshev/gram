import type { ChatThreadStatePatch } from "@gram/api-client";

type ThreadStatePusher = (threadKey: string, patch: ChatThreadStatePatch) => void;
let threadStatePusher: ThreadStatePusher | null = null;

/** Registered by the app so chat-list actions reach the account's other devices. */
export function setThreadStatePusher(pusher: ThreadStatePusher | null): void {
  threadStatePusher = pusher;
}

function pushThreadState(threadKey: string, patch: ChatThreadStatePatch): void {
  try {
    threadStatePusher?.(threadKey, patch);
  } catch {
    // Sync failures must not break the local action.
  }
}

import { create } from "zustand";
import type { FriendRequestsListResponse } from "@gram/api-client";
import type { AccountId } from "@gram/protocol";
import { EMPTY_FRIEND_REQUESTS } from "../lib/friends.js";
import type { WalletProfile } from "../lib/profile.js";
import type { WalletSession } from "../adapters/interfaces.js";
import type { ChatBubble, ThreadActivity } from "../lib/chat-service.js";
import type { GroupRecord } from "../lib/groups.js";
import type { ServerRecord } from "../lib/servers.js";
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
  purgeDeletedBubble,
  stampChatBubble,
  toggleReactionList,
} from "../lib/message-ux.js";
import {
  readStoredAccounts,
  registerLiveWalletSession,
  upsertStoredAccount,
  writeActiveAccountId,
  type StoredAccountEntry,
} from "../lib/multi-account.js";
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
  accounts: StoredAccountEntry[];
  profiles: Record<string, WalletProfile | null>;
  threads: Record<string, ChatBubble[]>;
  threadActivity: Record<string, ThreadActivity>;
  threadPrefs: ThreadPrefsStore;
  groupSettings: GroupSettingsStore;
  groups: GroupRecord[];
  communities: ServerRecord[];
  friendRequests: FriendRequestsListResponse;
  setSession(session: WalletSession | null): void;
  setGroups(groups: GroupRecord[]): void;
  setCommunities(communities: ServerRecord[]): void;
  setThreadActivity(activity: Record<string, ThreadActivity>): void;
  setFriendRequests(friendRequests: FriendRequestsListResponse): void;
  setProfile(accountId: string, profile: WalletProfile | null): void;
  openThread(peer: AccountId): void;
  setThread(peer: AccountId, messages: ChatBubble[]): void;
  appendMessage(peer: AccountId, message: ChatBubble): void;
  mergeThread(peer: AccountId, messages: ChatBubble[]): void;
  updateMessage(peer: AccountId, message: ChatBubble): void;
  deleteMessage(peer: AccountId, message: ChatBubble, scope?: "everyone" | "me"): void;
  refreshAccounts(): void;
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
  accounts: readStoredAccounts(),
  profiles: {},
  threads: {},
  threadActivity: {},
  threadPrefs: {},
  groupSettings: {},
  groups: [],
  communities: [],
  friendRequests: EMPTY_FRIEND_REQUESTS,
  setSession(session) {
    const prevAccount = get().session?.accountId ?? null;
    const nextAccount = session?.accountId ?? null;
    let accounts = readStoredAccounts();
    if (session) {
      registerLiveWalletSession(session);
      const profile = get().profiles[session.accountId];
      accounts = upsertStoredAccount({
        accountId: session.accountId,
        network: session.network,
        walletName: session.walletName,
        ...(profile
          ? { displayName: profile.displayName ?? null, avatarUrl: profile.avatarUrl ?? null }
          : {}),
      });
      writeActiveAccountId(session.accountId);
    } else {
      writeActiveAccountId(null);
    }
    set({
      session,
      accounts,
      threadPrefs: session ? readThreadPrefs(session.accountId) : {},
      groupSettings: session ? readGroupSettings(session.accountId) : {},
      ...(prevAccount !== nextAccount
        ? { threads: {}, threadActivity: {}, groups: [], communities: [], friendRequests: EMPTY_FRIEND_REQUESTS }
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
  setCommunities(communities) {
    if (!get().session) {
      set({ communities: [] });
      return;
    }
    set({ communities: [...communities] });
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
    const existingAccount =
      profile && readStoredAccounts().find((entry) => entry.accountId === accountId);
    const accounts = existingAccount
      ? upsertStoredAccount({
          accountId: existingAccount.accountId,
          network: existingAccount.network,
          walletName: existingAccount.walletName,
          ...(profile.displayName ? { displayName: profile.displayName } : {}),
          ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
        })
      : get().accounts;
    set((state) => ({
      profiles: { ...state.profiles, [accountId]: profile },
      accounts,
    }));
  },
  openThread(peer) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const wasDeleted = Boolean(get().threadPrefs[peer]?.deleted);
    const nextPrefs =
      accountId && wasDeleted ? updateThreadPrefs(accountId, peer, { deleted: false }) : null;
    if (wasDeleted) pushThreadState(peer, { hidden: false });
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
    if (wasDeleted) pushThreadState(peer, { hidden: false });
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
  updateMessage(peer, message) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const key = messageKey(message);
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: (state.threads[peer] ?? []).map((item) =>
          messageKey(item) === key ? stampChatBubble(message) : item,
        ),
      },
    }));
  },
  deleteMessage(peer, message, scope = "me") {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const deletedAt = message.deletedAt ?? new Date().toISOString();
    const deletedBy = message.deletedBy ?? accountId;
    const key = messageKey(message);
    const purged = purgeDeletedBubble(message, {
      deletedAt,
      deletedBy,
      deletedScope: scope,
    });
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: (state.threads[peer] ?? []).map((item) =>
          messageKey(item) === key ? purged : item,
        ),
      },
    }));
    persistMessageUx(accountId, peer, purged, {
      deleted: true,
      deletedAt,
      deletedBy,
      deletedScope: scope,
    });
  },
  refreshAccounts() {
    set({ accounts: readStoredAccounts() });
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
    pushThreadState(threadKey, { muted });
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
    pushThreadState(threadKey, {
      markedUnread,
      readUpTo: markedUnread ? null : naturalPeerMessages,
    });
  },
  deleteThread(threadKey) {
    const accountId = get().session?.accountId;
    if (!accountId) return;
    const nextPrefs = updateThreadPrefs(accountId, threadKey, {
      deleted: true,
      markedUnread: false,
    });
    pushThreadState(threadKey, { hidden: true, markedUnread: false });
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
      accounts: readStoredAccounts(),
      profiles: {},
      threads: {},
      threadActivity: {},
      threadPrefs: {},
      groupSettings: {},
      groups: [],
      communities: [],
      friendRequests: EMPTY_FRIEND_REQUESTS,
    });
    useShell.getState().reset();
  },
}));
