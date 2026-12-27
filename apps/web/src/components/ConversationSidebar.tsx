import { NavLink, useLocation } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { isFriend } from "../lib/friends.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useShell, type ChatListFilter } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { SidebarSearchResults } from "./SidebarSearchResults.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { useEffect, useState } from "react";
import type { ChatBubble } from "../lib/chat-service.js";

function matchesQuery(query: string, ...parts: Array<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(needle));
}

export function ThreadAvatar({
  accountId,
  label,
  fallback,
}: {
  accountId?: string;
  label: string;
  fallback?: string;
}) {
  const profile = useWalletProfile(accountId);
  const view = accountId ? viewProfile(accountId, profile.data ?? null) : null;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [view?.avatarUrl]);
  const showImage = Boolean(view?.avatarUrl) && !imageFailed;
  const initial = (fallback ?? (view ? formatHandle(view.displayName) : label))
    .slice(0, 1)
    .toUpperCase();
  if (showImage) {
    return (
      <img
        className="avatar thread-avatar"
        src={view?.avatarUrl ?? undefined}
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

function previewFor(
  threadId: string,
  selfId: string,
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
): { preview: string; stamp: string } {
  const messages = threads[threadId] ?? [];
  const last = messages[messages.length - 1];
  if (!last) return { preview: "No messages yet", stamp: "" };
  if (last.deleted)
    return {
      preview: `${last.deletedBy ?? last.from} deleted a message`,
      stamp: last.consensusTimestamp ?? "",
    };
  if (last.amount)
    return {
      preview: `${last.amount} ℏ ${last.from === selfId ? "sent" : "received"} · Confirmed`,
      stamp: last.consensusTimestamp ?? "",
    };
  if (last.attachment)
    return { preview: last.attachment.name, stamp: last.consensusTimestamp ?? "" };
  return { preview: last.text ?? "", stamp: last.consensusTimestamp ?? "" };
}

export function unreadCount(
  threadId: string,
  selfId: string,
  active: boolean,
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
): number {
  if (active) return 0;
  return (threads[threadId] ?? []).filter((message) => message.from !== selfId).length;
}

export function formatThreadStamp(stamp: string): string {
  if (!stamp) return "";
  const seconds = Number(stamp.split(".")[0]);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return new Date(seconds * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function totalUnreadCount(
  selfId: string,
  pathname: string,
  groupIds: string[],
  threads: Record<string, ChatBubble[]> = useSession.getState().threads,
): number {
  let total = 0;
  for (const threadId of Object.keys(threads)) {
    if (threadId === selfId) continue;
    const active = threadId.startsWith("group:")
      ? pathname === `/groups/${threadId.slice("group:".length)}`
      : pathname === `/chats/${threadId}`;
    total += unreadCount(threadId, selfId, active, threads);
  }
  for (const groupId of groupIds) {
    const key = groupThreadKey(groupId);
    if (threads[key]) continue;
    total += unreadCount(key, selfId, pathname === `/groups/${groupId}`, threads);
  }
  return total;
}

function filterAllows(
  filter: ChatListFilter,
  kind: "saved" | "dm" | "group",
  unread: number,
  friend: boolean,
): boolean {
  if (filter === "all") return true;
  if (filter === "unread") return unread > 0;
  if (filter === "friends") return kind === "dm" && friend;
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

function DmRow({
  accountId,
  selfId,
  query,
  filter,
  threads,
}: {
  accountId: string;
  selfId: string;
  query: string;
  filter: ChatListFilter;
  threads: Record<string, ChatBubble[]>;
}) {
  const profile = useWalletProfile(accountId);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const location = useLocation();
  const active = location.pathname === `/chats/${accountId}`;
  const { preview, stamp } = previewFor(accountId, selfId, threads);
  const unread = unreadCount(accountId, selfId, active, threads);
  const friend = isFriend(selfId, accountId);
  const verified = useGramVerified(accountId);
  if (!filterAllows(filter, "dm", unread, friend)) return null;
  if (!matchesQuery(query, handle, accountId, preview)) return null;
  return (
    <NavLink className="thread-row" to={`/chats/${accountId}`} aria-label={handle}>
      <ThreadAvatar accountId={accountId} label={handle} />
      <span className="thread-row-copy">
        <span className="thread-row-top">
          <span className="thread-row-title">
            <b>{handle}</b>
            {verified ? <VerifiedMark tone="gold" /> : null}
          </span>
          {stamp ? <time className="thread-row-stamp">{formatThreadStamp(stamp)}</time> : null}
        </span>
        <small>{preview}</small>
      </span>
      {unread > 0 ? <span className="unread-badge">{unread}</span> : null}
    </NavLink>
  );
}

export function ConversationSidebar() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const profiles = useSession((state) => state.profiles);
  const search = useShell((state) => state.search);
  const filter = useShell((state) => state.listFilter);
  const location = useLocation();
  if (!session) {
    return (
      <div className="sidebar-scroll">
        <p className="note">Connect a wallet to open Saved Notes, DMs, and groups.</p>
      </div>
    );
  }

  const serversActive =
    location.pathname.startsWith("/servers") || location.pathname.startsWith("/i/");
  const groups = runtime.chat.listGroups().filter((group) => group.kind === "group");
  const servers = runtime.chat.listServers();
  const dmIds = Object.keys(threads).filter(
    (id) => !id.startsWith("group:") && id !== session.accountId,
  );

  if (serversActive) {
    return (
      <div className="sidebar-scroll">
        <nav className="stack" aria-label="Joined servers">
          <strong>Your servers</strong>
          {servers.length === 0 ? <p className="note">No servers yet.</p> : null}
          {servers.map((server) => {
            if (
              !matchesQuery(search, server.name, ...server.channels.map((channel) => channel.name))
            ) {
              return null;
            }
            return (
              <div key={server.id} className="stack">
                <NavLink
                  className="thread-row"
                  to={`/servers/${server.id}`}
                  aria-label={server.name}
                >
                  <ThreadAvatar label={server.name} />
                  <span className="thread-row-copy">
                    <b>{server.name}</b>
                    <small>{server.channels.length} channels</small>
                  </span>
                </NavLink>
                {server.channels.map((channel) => (
                  <NavLink
                    key={channel.id}
                    className="thread-row channel"
                    to={`/servers/${server.id}/${channel.id}`}
                    aria-label={`#${channel.name}`}
                  >
                    <span className="thread-row-copy">
                      <b>#{channel.name}</b>
                    </span>
                  </NavLink>
                ))}
              </div>
            );
          })}
        </nav>
      </div>
    );
  }

  if (search.trim()) {
    return <SidebarSearchResults query={search} />;
  }

  const savedPreview = previewFor(session.accountId, session.accountId, threads);
  const savedUnread = unreadCount(
    session.accountId,
    session.accountId,
    location.pathname === `/chats/${session.accountId}`,
    threads,
  );
  const savedVisible =
    filterAllows(filter, "saved", savedUnread, false) &&
    matchesQuery(search, "Saved Notes", "You", session.accountId, savedPreview.preview);

  const visibleGroups = groups.filter((group) => {
    const key = groupThreadKey(group.id);
    const { preview } = previewFor(key, session.accountId, threads);
    const unread = unreadCount(
      key,
      session.accountId,
      location.pathname === `/groups/${group.id}`,
      threads,
    );
    return (
      filterAllows(filter, "group", unread, false) && matchesQuery(search, group.name, preview)
    );
  });

  const visibleDms = dmIds.filter((id) => {
    const unread = unreadCount(
      id,
      session.accountId,
      location.pathname === `/chats/${id}`,
      threads,
    );
    const { preview } = previewFor(id, session.accountId, threads);
    const handle = formatHandle(viewProfile(id, profiles[id] ?? null).displayName);
    return (
      filterAllows(filter, "dm", unread, isFriend(session.accountId, id)) &&
      matchesQuery(search, handle, id, preview)
    );
  });

  return (
    <div className="sidebar-scroll">
      <nav className="conversation-list" aria-label="Conversations">
        {savedVisible ? (
          <NavLink
            className="thread-row"
            to={`/chats/${session.accountId}`}
            aria-label="You"
          >
            <ThreadAvatar accountId={session.accountId} label="You" />
            <span className="thread-row-copy">
              <span className="thread-row-top">
                <span className="thread-row-title">
                  <b>You</b>
                </span>
                {savedPreview.stamp ? (
                  <time className="thread-row-stamp">{formatThreadStamp(savedPreview.stamp)}</time>
                ) : null}
              </span>
              <small>
                {savedPreview.preview === "No messages yet"
                  ? session.accountId
                  : savedPreview.preview}
              </small>
            </span>
            {savedUnread > 0 ? <span className="unread-badge">{savedUnread}</span> : null}
          </NavLink>
        ) : null}
        {visibleGroups.map((group) => {
          const key = groupThreadKey(group.id);
          const { preview, stamp } = previewFor(key, session.accountId, threads);
          const unread = unreadCount(
            key,
            session.accountId,
            location.pathname === `/groups/${group.id}`,
            threads,
          );
          return (
            <NavLink
              key={group.id}
              className="thread-row"
              to={`/groups/${group.id}`}
              aria-label={group.name}
            >
              <ThreadAvatar label={group.name} />
              <span className="thread-row-copy">
                <span className="thread-row-top">
                  <span className="thread-row-title">
                    <b>{group.name}</b>
                  </span>
                  {stamp ? (
                    <time className="thread-row-stamp">{formatThreadStamp(stamp)}</time>
                  ) : null}
                </span>
                <small>
                  {group.members.length} members · {preview}
                </small>
              </span>
              {unread > 0 ? <span className="unread-badge">{unread}</span> : null}
            </NavLink>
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
          />
        ))}
        {!savedVisible && visibleGroups.length === 0 && visibleDms.length === 0 ? (
          <p className="note">No conversations match this filter.</p>
        ) : null}
      </nav>
    </div>
  );
}
