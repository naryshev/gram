import { NavLink, useLocation } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { useEffect, useId, useState, type ReactNode } from "react";

function matchesQuery(query: string, ...parts: Array<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(needle));
}

function ThreadAvatar({ accountId, label }: { accountId?: string; label: string }) {
  const profile = useWalletProfile(accountId);
  const view = accountId ? viewProfile(accountId, profile.data ?? null) : null;
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [view?.avatarUrl]);
  const showImage = Boolean(view?.avatarUrl) && !imageFailed;
  const initial = (view ? formatHandle(view.displayName) : label).slice(0, 1).toUpperCase();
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

function previewFor(threadId: string, selfId: string): { preview: string; stamp: string } {
  const messages = useSession.getState().threads[threadId] ?? [];
  const last = messages[messages.length - 1];
  if (!last) return { preview: "No messages yet", stamp: "" };
  if (last.amount)
    return {
      preview: `${last.amount} ℏ ${last.from === selfId ? "sent" : "received"} · Confirmed`,
      stamp: last.consensusTimestamp ?? "",
    };
  if (last.attachment)
    return { preview: last.attachment.name, stamp: last.consensusTimestamp ?? "" };
  return { preview: last.text ?? "", stamp: last.consensusTimestamp ?? "" };
}

function unreadCount(threadId: string, selfId: string, active: boolean): number {
  if (active) return 0;
  return (useSession.getState().threads[threadId] ?? []).filter(
    (message) => message.from !== selfId,
  ).length;
}

function DmRow({ accountId, selfId, query }: { accountId: string; selfId: string; query: string }) {
  const profile = useWalletProfile(accountId);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const location = useLocation();
  const active = location.pathname === `/chats/${accountId}`;
  const { preview } = previewFor(accountId, selfId);
  const unread = unreadCount(accountId, selfId, active);
  if (!matchesQuery(query, handle, accountId, preview)) return null;
  return (
    <NavLink className="thread-row" to={`/chats/${accountId}`} aria-label={handle}>
      <ThreadAvatar accountId={accountId} label={handle} />
      <span className="thread-row-copy">
        <b>{handle}</b>
        <small>{preview}</small>
      </span>
      {unread > 0 ? <span className="unread-badge">{unread}</span> : null}
    </NavLink>
  );
}

function CollapsibleSection({
  title,
  children,
}: {
  title: "CHANNELS" | "CHATS";
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const panelId = useId();
  return (
    <nav className="sidebar-section" aria-label={title}>
      <button
        className="sidebar-section-toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
      >
        <svg
          className="sidebar-section-chevron"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M4.2 6.2 8 10l3.8-3.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>{title}</span>
      </button>
      {expanded ? (
        <div id={panelId} className="sidebar-section-body">
          {children}
        </div>
      ) : null}
    </nav>
  );
}

export function ConversationSidebar() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const search = useShell((state) => state.search);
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

  const savedVisible = matchesQuery(search, "Saved Notes", "You", session.accountId);

  return (
    <div className="sidebar-scroll">
      <CollapsibleSection title="CHANNELS">
        {groups.length === 0 ? <p className="note">No channels yet.</p> : null}
        {groups.map((group) => {
          const key = `group:${group.id}`;
          const { preview } = previewFor(key, session.accountId);
          if (!matchesQuery(search, group.name, preview)) return null;
          const unread = unreadCount(
            key,
            session.accountId,
            location.pathname === `/groups/${group.id}`,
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
                <b>{group.name}</b>
                <small>
                  {group.members.length} members · {preview}
                </small>
              </span>
              {unread > 0 ? <span className="unread-badge">{unread}</span> : null}
            </NavLink>
          );
        })}
      </CollapsibleSection>
      <CollapsibleSection title="CHATS">
        {savedVisible ? (
          <NavLink
            className="thread-row"
            to={`/chats/${session.accountId}`}
            aria-label="Saved Notes · You"
          >
            <ThreadAvatar accountId={session.accountId} label="You" />
            <span className="thread-row-copy">
              <b>Saved Notes · You</b>
              <small>{session.accountId}</small>
            </span>
          </NavLink>
        ) : null}
        {dmIds.length === 0 ? <p className="note">No direct chats yet.</p> : null}
        {dmIds.map((id) => (
          <DmRow key={id} accountId={id} selfId={session.accountId} query={search} />
        ))}
      </CollapsibleSection>
    </div>
  );
}
