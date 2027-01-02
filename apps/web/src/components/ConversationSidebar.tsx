import { deletedPlaceholderCopy } from "../lib/message-ux.js";
import { NavLink, useLocation, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import type { FriendRequest, FriendRequestsListResponse } from "@gram/api-client";
import { isFriendWithState } from "../lib/friends.js";
import { isValidGroupAvatarDataUrl, resolveGroupDisplay } from "../lib/group-settings.js";
import { formatHandle } from "../lib/handles.js";
import { usePendingDms } from "../lib/pending-dms-store.js";
import { isPhantomSelfGroup } from "../lib/groups.js";
import { viewProfile } from "../lib/profile.js";
import {
  isThreadDeleted,
  isThreadMuted,
  type ThreadPrefsStore,
} from "../lib/thread-prefs.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useNotifyStore } from "../lib/notify-store.js";
import type { VerifiedNotification } from "../lib/notify-crypto.js";
import { formatDomainDisplay } from "../lib/notify-guards.js";
import { unreadMessages } from "../lib/read-state.js";
import { useShell, type ChatListFilter } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { TypingIndicator } from "./TypingIndicator.js";
import { badgeNotificationsEnabled } from "../lib/gram-settings.js";
import { useGramSettings } from "../hooks/useGramSettings.js";
import { SidebarSearchResults } from "./SidebarSearchResults.js";
import { resolveSearchQuery } from "../lib/smart-search.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { ChatBubble, ThreadActivity } from "../lib/chat-service.js";
import { confirmIfFramed } from "./FramedConfirm.js";

function matchesQuery(query: string, ...parts: Array<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(needle));
}

export function ThreadAvatar({
  accountId,
  imageUrl,
  label,
  fallback,
}: {
  accountId?: string;
  imageUrl?: string | null;
  label: string;
  fallback?: string;
}) {
  const profile = useWalletProfile(accountId);
  const view = accountId ? viewProfile(accountId, profile.data ?? null) : null;
  const rawUrl = imageUrl ?? view?.avatarUrl ?? null;
  const resolvedUrl =
    rawUrl && rawUrl.startsWith("data:")
      ? isValidGroupAvatarDataUrl(rawUrl)
        ? rawUrl
        : null
      : rawUrl;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [resolvedUrl]);
  const showImage = Boolean(resolvedUrl) && !imageFailed;
  const initial = (fallback ?? (view ? formatHandle(view.displayName) : label))
    .slice(0, 1)
    .toUpperCase();
  if (showImage) {
    return (
      <img
        className="avatar thread-avatar"
        src={resolvedUrl ?? undefined}
        alt=""
        onError={() => setImageFailed(true)}
      />
    );
  }
  return (
    <div className="avatar thread-avatar" aria-hidden="true">
      {initial}
    </div>
  );
}

function MutedIcon() {
  return (
    <span className="thread-muted-icon" aria-label="Notifications muted" title="Notifications muted">
      <svg viewBox="0 0 20 20" width="13" height="13" aria-hidden="true">
        <path
          fill="currentColor"
          d="M15.8 14.5 5.5 4.2 4.3 5.4l1.4 1.4A4.8 4.8 0 0 0 5 9.3V13l-1.5 1.5v.8h10.8l1.5 1.5 1.2-1.2-1.2-1.1ZM10 17.5a2 2 0 0 0 1.9-1.5H8.1A2 2 0 0 0 10 17.5ZM15 12.1V9.3a5 5 0 0 0-3.8-4.9V3.8a1.2 1.2 0 1 0-2.4 0v.6a5 5 0 0 0-.9.3l7.1 7.4Z"
        />
      </svg>
    </span>
  );
}

function previewFor(
  threadId: string,
  selfId: string,
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
  threadActivity: Record<string, ThreadActivity> = useSession.getState().threadActivity,
  hasUndecryptable = false,
): { preview: string; stamp: string } {
  const messages = threads[threadId] ?? [];
  const last = messages[messages.length - 1];
  if (!last) {
    const activity = threadActivity[threadId];
    if (hasUndecryptable) {
      return {
        preview: "Earlier messages can't be shown",
        stamp: activity?.lastMessageAt ?? "",
      };
    }
    if (activity && activity.messageCount > 0) {
      return {
        preview:
          activity.messageCount === 1
            ? "Encrypted message"
            : `${activity.messageCount} encrypted messages`,
        stamp: activity.lastMessageAt ?? "",
      };
    }
    return { preview: "No messages yet", stamp: "" };
  }
  const stamp = last.sentAt ?? last.consensusTimestamp ?? "";
  if (last.systemEvent) {
    return {
      preview: last.systemEvent.text,
      stamp,
    };
  }
  if (last.deleted)
    return {
      preview: deletedPlaceholderCopy(last, selfId),
      stamp: last.deletedAt ?? stamp,
    };
  if (last.amount)
    return {
      preview:
        last.paymentStatus === "sending"
          ? "Sending payment…"
          : last.paymentStatus === "confirming" || last.paymentStatus === "pending"
            ? `${last.amount} ℏ · Still confirming`
            : last.paymentStatus === "failed" || last.paymentStatus === "rejected"
              ? `${last.amount} ℏ · Failed`
              : last.paymentStatus === "confirmed"
                ? `${last.amount} ℏ ${last.from === selfId ? "sent" : "received"} · Confirmed`
                : `${last.amount} ℏ · Unverified`,
      stamp,
    };
  if (last.attachment) return { preview: last.attachment.name, stamp };
  return { preview: last.text ?? "", stamp };
}

export function unreadCount(
  threadId: string,
  selfId: string,
  active: boolean,
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
  prefs: ThreadPrefsStore = useSession.getState().threadPrefs,
): number {
  const pref = prefs[threadId];
  if (pref?.deleted) return 0;
  const natural = (threads[threadId] ?? []).filter(
    (message) => message.from !== selfId && !message.systemEvent,
  ).length;
  if (pref?.markedUnread) return Math.max(1, natural);
  if (active) return 0;
  return unreadMessages(threads[threadId] ?? [], selfId, pref);
}

export function formatThreadStamp(stamp: string): string {
  if (!stamp) return "";
  if (stamp.includes("T")) {
    const date = new Date(stamp);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  const seconds = Number(stamp.split(".")[0]);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function countBadge(
  threadId: string,
  selfId: string,
  active: boolean,
  threads: Record<string, ChatBubble[]>,
  prefs: ThreadPrefsStore,
): number {
  if (!badgeNotificationsEnabled(selfId, threadId)) return 0;
  return unreadCount(threadId, selfId, active, threads, prefs);
}

export function totalUnreadCount(
  selfId: string,
  pathname: string,
  groupIds: string[],
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
  prefs: ThreadPrefsStore = useSession.getState().threadPrefs,
): number {
  let total = 0;
  const counted = new Set<string>();
  for (const threadId of Object.keys(threads)) {
    counted.add(threadId);
    const active = threadId.startsWith("group:")
      ? pathname === `/groups/${threadId.slice("group:".length)}`
      : pathname === `/chats/${threadId}`;
    if (threadId === selfId && !prefs[threadId]?.markedUnread) continue;
    total += countBadge(threadId, selfId, active, threads, prefs);
  }
  for (const groupId of groupIds) {
    const key = groupThreadKey(groupId);
    if (counted.has(key)) continue;
    counted.add(key);
    total += countBadge(key, selfId, pathname === `/groups/${groupId}`, threads, prefs);
  }
  for (const [threadId, pref] of Object.entries(prefs)) {
    if (counted.has(threadId) || pref.deleted || !pref.markedUnread) continue;
    const active = threadId.startsWith("group:")
      ? pathname === `/groups/${threadId.slice("group:".length)}`
      : pathname === `/chats/${threadId}`;
    total += countBadge(threadId, selfId, active, threads, prefs);
  }
  return total;
}

function filterAllows(
  filter: ChatListFilter,
  kind: "saved" | "dm" | "group",
  friend: boolean,
): boolean {
  if (filter === "all") return true;
  if (filter === "friends") return kind === "dm" && friend;
  if (filter === "requests" || filter === "communities") return false;
  return kind === "group";
}

function useGramVerified(accountId: string): boolean {
  const runtime = useRuntime();
  const [verified, setVerified] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setVerified(false);
    void runtime.chat
      .lookupWallet(accountId)
      .then((lookup) => {
        if (!cancelled) setVerified(Boolean(lookup.gramDeviceActive));
      })
      .catch(() => {
        if (!cancelled) setVerified(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, runtime.chat]);
  return verified;
}

function GramVerifiedMark({ accountId }: { accountId: string }) {
  const verified = useGramVerified(accountId);
  return verified ? <VerifiedMark tone="gold" /> : null;
}

function SidebarRowMenu({
  threadKey,
  label,
  muted,
  unread,
  active,
}: {
  threadKey: string;
  label: string;
  muted: boolean;
  unread: number;
  active: boolean;
}) {
  const navigate = useNavigate();
  const setThreadMuted = useSession((state) => state.setThreadMuted);
  const setThreadMarkedUnread = useSession((state) => state.setThreadMarkedUnread);
  const deleteThread = useSession((state) => state.deleteThread);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const first = wrapRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = [...(wrapRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    if (items.length === 0) return;
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    }
  }

  return (
    <div className={`thread-row-menu-wrap${open ? " is-open" : ""}`} ref={wrapRef}>
      <button
        ref={triggerRef}
        className="thread-row-actions"
        type="button"
        aria-label={`Chat options for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
      >
        ⋯
      </button>
      {open ? (
        <div
          id={menuId}
          className="thread-row-menu"
          role="menu"
          aria-label={`Chat options for ${label}`}
          onKeyDown={onMenuKeyDown}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setThreadMuted(threadKey, !muted);
              setOpen(false);
            }}
          >
            {muted ? "Unmute notifications" : "Mute notifications"}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setThreadMarkedUnread(threadKey, unread === 0);
              setOpen(false);
            }}
          >
            {unread > 0 ? "Mark as read" : "Mark as unread"}
          </button>
          <button
            className="thread-row-menu-delete"
            type="button"
            role="menuitem"
            onClick={() => {
              void (async () => {
                if (!(await confirmIfFramed("Delete this chat?"))) return;
                deleteThread(threadKey);
                setOpen(false);
                if (active) navigate("/chats");
              })();
            }}
          >
            Delete
          </button>
        </div>
      ) : null}
    </div>
  );
}

function PendingRequestRow({
  request,
  query,
}: {
  request: FriendRequest;
  query: string;
}) {
  const profile = useWalletProfile(request.fromAccount);
  const view = viewProfile(request.fromAccount, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const location = useLocation();
  const active = location.pathname === `/chats/request/${request.id}`;
  const preview = request.introMessage?.trim() || "Sent you a message request";
  if (!matchesQuery(query, handle, request.fromAccount, preview)) return null;
  return (
    <div className={`thread-row-item pending-request-row${active ? " is-active" : ""}`}>
      <NavLink
        className="thread-row"
        to={`/chats/request/${request.id}`}
        aria-label={`Message request from ${handle}`}
      >
        <ThreadAvatar accountId={request.fromAccount} label={handle} />
        <span className="thread-row-copy">
          <span className="thread-row-top">
            <span className="thread-row-title">
              <b>{handle}</b>
              <GramVerifiedMark accountId={request.fromAccount} />
            </span>
            {request.createdAt ? (
              <time className="thread-row-stamp">{formatThreadStamp(request.createdAt)}</time>
            ) : null}
          </span>
          <span className="thread-row-bottom">
            <small>{preview}</small>
            <span className="request-row-badge">Request</span>
          </span>
        </span>
      </NavLink>
    </div>
  );
}

function DmRow({
  accountId,
  selfId,
  query,
  filter,
  threads,
  threadActivity,
  threadPrefs,
  friendRequests,
}: {
  accountId: string;
  selfId: string;
  query: string;
  filter: ChatListFilter;
  threads: Record<string, ChatBubble[]>;
  threadActivity: Record<string, ThreadActivity>;
  threadPrefs: ThreadPrefsStore;
  friendRequests: FriendRequestsListResponse;
}) {
  const profile = useWalletProfile(accountId);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const runtime = useRuntime();
  const location = useLocation();
  const active = location.pathname === `/chats/${accountId}`;
  const { preview, stamp } = previewFor(accountId, selfId, threads, threadActivity, Boolean(runtime.chat.hasUndecryptableMessages?.(accountId)));
  const unread = unreadCount(accountId, selfId, active, threads, threadPrefs);
  const muted = isThreadMuted(selfId, accountId, threadPrefs);
  const friend = isFriendWithState(selfId, accountId, friendRequests);
  if (isThreadDeleted(selfId, accountId, threadPrefs)) return null;
  if (!filterAllows(filter, "dm", friend)) return null;
  if (!matchesQuery(query, handle, accountId, preview)) return null;
  return (
    <div className={`thread-row-item${active ? " is-active" : ""}`}>
      <NavLink
        className="thread-row"
        to={`/chats/${accountId}`}
        aria-label={handle}
        onClick={() => {
          useSession.getState().markThreadRead(accountId);
        }}
      >
        <ThreadAvatar accountId={accountId} label={handle} />
        <span className="thread-row-copy">
          <span className="thread-row-top">
            <span className="thread-row-title">
              <b>{handle}</b>
              <GramVerifiedMark accountId={accountId} />
              {muted ? <MutedIcon /> : null}
            </span>
            {stamp ? <time className="thread-row-stamp">{formatThreadStamp(stamp)}</time> : null}
          </span>
          <span className="thread-row-bottom">
            <small>
              <TypingIndicator threadKey={accountId} fallback={preview} />
            </small>
            {unread > 0 && badgeNotificationsEnabled(selfId, accountId) ? <span className="unread-badge">{unread}</span> : null}
          </span>
        </span>
      </NavLink>
      <SidebarRowMenu
        threadKey={accountId}
        label={handle}
        muted={muted}
        unread={unread}
        active={active}
      />
    </div>
  );
}

function DappNotifyRow({ item }: { item: VerifiedNotification }) {
  const location = useLocation();
  const to =
    item.box === "requests"
      ? `/chats/notify/request/${item.dappId}/${item.notificationId}`
      : `/chats/notify/${item.dappId}/${item.notificationId}`;
  const active = location.pathname === to;
  const domain = item.dapp.domains[0] ? formatDomainDisplay(item.dapp.domains[0]) : "";
  const preview = item.secretCheck.blocked ? "Alert blocked for your safety" : item.title;
  const showUnread = item.box === "inbox" && !item.silent && !item.acked;
  return (
    <div
      className={`thread-row-item dapp-notify-row${item.category === "security" ? " is-security" : ""}${active ? " is-active" : ""}`}
      data-testid={`dapp-row-${item.notificationId}`}
    >
      <NavLink className="thread-row" to={to}>
        <span className="thread-avatar dapp-notify-avatar" aria-hidden="true">
          {item.dapp.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="thread-row-copy">
          <span className="thread-row-top">
            <span className="thread-row-title">
              <b>{item.dapp.name}</b>
              <VerifiedMark tone="gold" />
            </span>
            {item.category === "security" ? (
              <span className="dapp-notify-row-pill is-security">Security</span>
            ) : domain ? (
              <small className="dapp-notify-row-domain">{domain}</small>
            ) : null}
          </span>
          <span className="thread-row-bottom">
            <small>{preview}</small>
            {showUnread ? (
              <span className="unread-badge" data-testid="dapp-unread-badge">
                1
              </span>
            ) : null}
          </span>
        </span>
      </NavLink>
    </div>
  );
}

export function ConversationSidebar() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  // Re-render unread badges when the per-account notification settings change.
  useGramSettings(session?.accountId ?? null);
  const threadActivity = useSession((state) => state.threadActivity);
  const profiles = useSession((state) => state.profiles);
  const threadPrefs = useSession((state) => state.threadPrefs);
  const groupSettings = useSession((state) => state.groupSettings);
  const sessionGroups = useSession((state) => state.groups);
  const sessionCommunities = useSession((state) => state.communities);
  const friendRequests = useSession((state) => state.friendRequests);
  const notifyEnabled = useNotifyStore((state) => state.enabled);
  const notifyInbox = useNotifyStore((state) => state.inbox);
  const notifyRequests = useNotifyStore((state) => state.requests);
  const pendingDms = usePendingDms(session?.accountId);
  const [requestsExpanded, setRequestsExpanded] = useState(true);
  const searchRaw = useShell((state) => state.search);
  const searchAutoPrefix = useShell((state) => state.searchAutoPrefix);
  // An untouched auto-inserted "0.0." is not a query, so the normal list stays visible.
  const search = resolveSearchQuery({ value: searchRaw, autoPrefix: searchAutoPrefix });
  const filter = useShell((state) => state.listFilter);
  const location = useLocation();
  const setCommunities = useSession((state) => state.setCommunities);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void runtime.chat.refreshCommunities?.().then((list) => {
      if (!cancelled && list && useSession.getState().session?.accountId === session.accountId) {
        setCommunities(list);
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [runtime, session, setCommunities]);
  if (!session) {
    return (
      <div className="sidebar-scroll">
        <p className="note chats-card">Connect a wallet to open Saved Notes, DMs, and groups.</p>
      </div>
    );
  }

  const communities =
    sessionCommunities.length > 0 ? sessionCommunities : runtime.chat.listServers();
  const communityGroupIds = new Set(communities.flatMap((community) => (community.groups ?? []).map((g) => g.id)));
  const rawGroups = sessionGroups.length > 0 ? sessionGroups : runtime.chat.listGroups();
  const groups = rawGroups.filter(
    (group) =>
      group.kind === "group" &&
      !group.serverId &&
      !communityGroupIds.has(group.id) &&
      !isPhantomSelfGroup(group, session.accountId),
  );
  const dmIdSet = new Set(
    Object.keys(threads).filter((id) => !id.startsWith("group:") && id !== session.accountId),
  );
  for (const peer of Object.keys(pendingDms.outgoing)) {
    if (peer !== session.accountId) dmIdSet.add(peer);
  }
  const dmIds = [...dmIdSet];
  const waitingIncoming = pendingDms.incoming.filter((item) => {
    const existing = threads[item.sender] ?? [];
    return existing.filter((m) => !m.pending).length === 0;
  });

  const visibleCommunities =
    filter === "all" || filter === "communities"
      ? communities.filter((community) =>
          matchesQuery(search, community.name, community.description, "Community"),
        )
      : [];

  if (search.trim()) {
    return <SidebarSearchResults query={search} />;
  }

  const savedActive = location.pathname === `/chats/${session.accountId}`;
  const savedPreview = previewFor(session.accountId, session.accountId, threads, threadActivity, Boolean(runtime.chat.hasUndecryptableMessages?.(session.accountId)));
  const savedUnread = unreadCount(
    session.accountId,
    session.accountId,
    savedActive,
    threads,
    threadPrefs,
  );
  const savedMuted = isThreadMuted(session.accountId, session.accountId, threadPrefs);
  const savedVisible =
    !isThreadDeleted(session.accountId, session.accountId, threadPrefs) &&
    filterAllows(filter, "saved", false) &&
    matchesQuery(search, "Saved Notes", "You", session.accountId, savedPreview.preview);

  const visibleGroups = groups.filter((group) => {
    const key = groupThreadKey(group.id);
    if (isThreadDeleted(session.accountId, key, threadPrefs)) return false;
    const display = resolveGroupDisplay(group, groupSettings[group.id]);
    const { preview } = previewFor(key, session.accountId, threads, threadActivity, Boolean(runtime.chat.hasUndecryptableMessages?.(key)));
    return (
      filterAllows(filter, "group", false) && matchesQuery(search, display.name, preview)
    );
  });

  const visibleDms = dmIds.filter((id) => {
    if (isThreadDeleted(session.accountId, id, threadPrefs)) return false;
    const { preview } = previewFor(id, session.accountId, threads, threadActivity, Boolean(runtime.chat.hasUndecryptableMessages?.(id)));
    const handle = formatHandle(viewProfile(id, profiles[id] ?? null).displayName);
    return (
      filterAllows(filter, "dm", isFriendWithState(session.accountId, id, friendRequests)) &&
      matchesQuery(search, handle, id, preview)
    );
  });

  const incomingRequests = friendRequests.incoming.filter((req) => req.status === "pending");
  const visibleNotifyRequests = notifyEnabled ? notifyRequests : [];
  const visibleNotifyInbox = notifyEnabled && filter === "all" ? notifyInbox : [];
  const totalRequests = incomingRequests.length + visibleNotifyRequests.length;

  if (filter === "requests") {
    return (
      <div className="sidebar-scroll">
        <nav className="conversation-list chats-card" aria-label="Message requests">
          {totalRequests === 0 ? (
            <p className="note">No pending message requests.</p>
          ) : (
            <>
              {visibleNotifyRequests.map((item) => (
                <DappNotifyRow key={`${item.dappId}:${item.notificationId}`} item={item} />
              ))}
              {incomingRequests.map((req) => (
                <PendingRequestRow key={req.id} request={req} query={search} />
              ))}
            </>
          )}
        </nav>
      </div>
    );
  }

  return (
    <div className="sidebar-scroll">
      <nav className="conversation-list chats-card" aria-label="Conversations">
        {filter === "all" && totalRequests > 0 ? (
          <section className="pending-requests-section" aria-label="Message requests">
            <button
              className="pending-requests-toggle"
              type="button"
              aria-expanded={requestsExpanded}
              onClick={() => setRequestsExpanded((prev) => !prev)}
            >
              <span>Requests ({totalRequests})</span>
              <span className="pending-requests-chevron" aria-hidden="true">
                {requestsExpanded ? "▾" : "▸"}
              </span>
            </button>
            {requestsExpanded ? (
              <div className="pending-requests-list">
                {visibleNotifyRequests.map((item) => (
                  <DappNotifyRow key={`${item.dappId}:${item.notificationId}`} item={item} />
                ))}
                {incomingRequests.map((req) => (
                  <PendingRequestRow key={req.id} request={req} query={search} />
                ))}
              </div>
            ) : null}
          </section>
        ) : null}
        {visibleNotifyInbox.length > 0 ? (
          <section className="dapp-notify-inbox-section" aria-label="dApp notifications" data-testid="dapp-notify-inbox-section">
            {visibleNotifyInbox.map((item) => (
              <DappNotifyRow key={`${item.dappId}:${item.notificationId}`} item={item} />
            ))}
          </section>
        ) : null}
        {filter === "all" && waitingIncoming.length > 0 ? (
          <section
            className="pending-incoming-section"
            aria-label="Waiting messages"
            data-testid="pending-incoming-section"
          >
            {waitingIncoming.map((item) => {
              const handle = formatHandle(viewProfile(item.sender, profiles[item.sender] ?? null).displayName);
              const waitingCopy = `${item.count} ${item.count === 1 ? "message" : "messages"} waiting from ${item.sender}`;
              return (
                <div
                  key={`incoming-${item.sender}`}
                  className={`thread-row-item${location.pathname === `/chats/${item.sender}` ? " is-active" : ""}`}
                >
                  <NavLink
                    className="thread-row"
                    to={`/chats/${item.sender}`}
                    aria-label={waitingCopy}
                  >
                    <ThreadAvatar accountId={item.sender} label={handle} />
                    <span className="thread-row-copy">
                      <span className="thread-row-top">
                        <span className="thread-row-title">
                          <b>{handle}</b>
                        </span>
                        <span className="pending-incoming-pill">Waiting</span>
                      </span>
                      <span className="thread-row-bottom">
                        <small>{waitingCopy}</small>
                        <span className="unread-badge">{item.count}</span>
                      </span>
                    </span>
                  </NavLink>
                  <button
                    type="button"
                    className="pending-incoming-dismiss"
                    data-testid="pending-incoming-dismiss"
                    aria-label={"Dismiss waiting messages from " + item.sender}
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      void runtime.chat.dismissIncomingPendingDm?.(item.sender);
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              );
            })}
          </section>
        ) : null}
        {savedVisible ? (
          <div className={`thread-row-item${savedActive ? " is-active" : ""}`}>
            <NavLink
              className="thread-row"
              to={`/chats/${session.accountId}`}
              aria-label="You"
              onClick={() => {
                useSession.getState().markThreadRead(session.accountId);
              }}
            >
              <ThreadAvatar accountId={session.accountId} label="You" />
              <span className="thread-row-copy">
                <span className="thread-row-top">
                  <span className="thread-row-title">
                    <b>You</b>
                    <GramVerifiedMark key={session.accountId} accountId={session.accountId} />
                    {savedMuted ? <MutedIcon /> : null}
                  </span>
                  {savedPreview.stamp ? (
                    <time className="thread-row-stamp">
                      {formatThreadStamp(savedPreview.stamp)}
                    </time>
                  ) : null}
                </span>
                <span className="thread-row-bottom">
                  <small>
                    {savedPreview.preview === "No messages yet"
                      ? session.accountId
                      : savedPreview.preview}
                  </small>
                  {savedUnread > 0 && badgeNotificationsEnabled(session.accountId, session.accountId) ? <span className="unread-badge">{savedUnread}</span> : null}
                </span>
              </span>
            </NavLink>
            <SidebarRowMenu
              threadKey={session.accountId}
              label="You"
              muted={savedMuted}
              unread={savedUnread}
              active={savedActive}
            />
          </div>
        ) : null}
        {visibleCommunities.map((community) => {
          const commActive =
            location.pathname === `/servers/${community.id}` ||
            location.pathname.startsWith(`/servers/${community.id}/`);
          const groupCount = (community.groups ?? []).filter((g) => !g.isAnnouncement).length;
          const validAvatar =
            community.avatarDataUrl && isValidGroupAvatarDataUrl(community.avatarDataUrl)
              ? community.avatarDataUrl
              : null;
          return (
            <div
              key={community.id}
              className={`thread-row-item community-sidebar-row${commActive ? " is-active" : ""}`}
            >
              <NavLink
                className="thread-row"
                to={`/servers/${community.id}`}
                aria-label={`${community.name} community`}
              >
                {validAvatar ? (
                  <img
                    className="avatar thread-avatar community-row-avatar"
                    src={validAvatar}
                    alt=""
                  />
                ) : community.icon ? (
                  <div className="avatar thread-avatar community-row-avatar" aria-hidden="true">
                    {community.icon}
                  </div>
                ) : (
                  <div className="avatar thread-avatar community-row-avatar" aria-hidden="true">
                    {community.name.slice(0, 1).toUpperCase()}
                  </div>
                )}
                <span className="thread-row-copy">
                  <span className="thread-row-top">
                    <span className="thread-row-title">
                      <b>{community.name}</b>
                    </span>
                  </span>
                  <span className="thread-row-bottom">
                    <small>
                      Community{groupCount > 0 ? ` · ${groupCount} ${groupCount === 1 ? "group" : "groups"}` : ""}
                    </small>
                  </span>
                </span>
              </NavLink>
            </div>
          );
        })}
        {visibleGroups.map((group) => {
          const key = groupThreadKey(group.id);
          const groupActive = location.pathname === `/groups/${group.id}`;
          const display = resolveGroupDisplay(group, groupSettings[group.id]);
          const { preview, stamp } = previewFor(key, session.accountId, threads, threadActivity, Boolean(runtime.chat.hasUndecryptableMessages?.(key)));
          const unread = unreadCount(key, session.accountId, groupActive, threads, threadPrefs);
          const muted = isThreadMuted(session.accountId, key, threadPrefs);
          return (
            <div key={group.id} className={`thread-row-item${groupActive ? " is-active" : ""}`}>
              <NavLink
                className="thread-row"
                to={`/groups/${group.id}`}
                aria-label={display.name}
                onClick={() => {
                  useSession.getState().markThreadRead(key);
                }}
              >
                <ThreadAvatar imageUrl={display.avatarDataUrl} label={display.name} />
                <span className="thread-row-copy">
                  <span className="thread-row-top">
                    <span className="thread-row-title">
                      <b>{display.name}</b>
                      {muted ? <MutedIcon /> : null}
                    </span>
                    {stamp ? (
                      <time className="thread-row-stamp">{formatThreadStamp(stamp)}</time>
                    ) : null}
                  </span>
                  <span className="thread-row-bottom">
                    <small>
                      {group.members.length} members ·{" "}
                      <TypingIndicator threadKey={key} fallback={preview} />
                    </small>
                    {unread > 0 && badgeNotificationsEnabled(session.accountId, key) ? <span className="unread-badge">{unread}</span> : null}
                  </span>
                </span>
              </NavLink>
              <SidebarRowMenu
                threadKey={key}
                label={display.name}
                muted={muted}
                unread={unread}
                active={groupActive}
              />
            </div>
          );
        })}
        {visibleDms.map((id) => (
          <DmRow
            key={id}
            accountId={id}
            selfId={session.accountId}
            query={search}
            filter={filter}
            threads={threads}
            threadActivity={threadActivity}
            threadPrefs={threadPrefs}
            friendRequests={friendRequests}
          />
        ))}
        {!savedVisible && visibleCommunities.length === 0 && visibleGroups.length === 0 && visibleDms.length === 0 && !(filter === "all" && incomingRequests.length > 0) ? (
          <p className="note">No conversations match this filter.</p>
        ) : null}
      </nav>
    </div>
  );
}
