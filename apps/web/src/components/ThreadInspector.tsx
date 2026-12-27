import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import type { ChatBubble } from "../lib/chat-service.js";
import { bookmarkFriend, isFriend, unbookmarkFriend } from "../lib/friends.js";
import { formatHandle } from "../lib/handles.js";
import { notificationsEnabled, setNotificationsEnabled } from "../lib/notifications.js";
import { viewProfile } from "../lib/profile.js";
import { inviteUrl, listInvites } from "../lib/servers.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { VerifiedMark } from "./VerifiedMark.js";

const URL_RE = /https?:\/\/[^\s]+/gi;

type InspectorKind = "dm" | "self" | "group" | "channel";

interface InspectorTarget {
  kind: InspectorKind;
  threadId: string;
  title: string;
  accountId?: string;
  members: string[];
  description?: string;
  invite?: string | null;
}

function trimUrlPunctuation(raw: string): string {
  return raw.replace(/[),.;:!?]+$/g, "");
}

function extractLinks(messages: ChatBubble[]): string[] {
  const found = new Set<string>();
  for (const message of messages) {
    const text = message.text ?? "";
    for (const match of text.match(URL_RE) ?? []) {
      const cleaned = trimUrlPunctuation(match);
      if (cleaned) found.add(cleaned);
    }
  }
  return [...found];
}

function decodeChatSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function paymentReceiptCopy(amount: string, mine: boolean): string {
  return `${amount} ℏ ${mine ? "sent" : "received"} · Confirmed`;
}

function isMedia(mime: string | undefined): boolean {
  return Boolean(mime && /^(image|video|audio)\//.test(mime));
}

function MemberLine({ accountId }: { accountId: string }) {
  const profile = useWalletProfile(accountId);
  const openProfileCard = useShell((state) => state.openProfileCard);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const parsed = parseAccountId(accountId);
  const body = (
    <>
      <div className="avatar thread-avatar" aria-hidden="true">
        {handle.slice(0, 1).toUpperCase()}
      </div>
      <div>
        <div className="profile-footer-handle">
          <b>{handle}</b>
          <VerifiedMark />
        </div>
        <small>{accountId}</small>
      </div>
    </>
  );
  if (!parsed.ok) {
    return <div className="member-row inspector-member">{body}</div>;
  }
  return (
    <button
      className="member-row inspector-member profile-open"
      type="button"
      aria-label={`Open profile for ${handle}`}
      onClick={() => openProfileCard(parsed.accountId)}
    >
      {body}
    </button>
  );
}

export function inspectorAvailable(pathname: string): boolean {
  const chatMatch = pathname.match(/^\/chats\/([^/]+)$/);
  if (chatMatch) {
    const decoded = decodeChatSegment(chatMatch[1] ?? "");
    return Boolean(decoded && parseAccountId(decoded).ok);
  }
  return /^\/groups\/[^/]+$/.test(pathname) || /^\/servers\/[^/]+/.test(pathname);
}

function resolveTarget(
  pathname: string,
  selfId: string | undefined,
  groups: ReturnType<ReturnType<typeof useRuntime>["chat"]["listGroups"]>,
  servers: ReturnType<ReturnType<typeof useRuntime>["chat"]["listServers"]>,
): InspectorTarget | null {
  if (!selfId) return null;

  const chatMatch = pathname.match(/^\/chats\/([^/]+)$/);
  if (chatMatch) {
    const decoded = decodeChatSegment(chatMatch[1] ?? "");
    if (!decoded) return null;
    const parsed = parseAccountId(decoded);
    if (!parsed.ok) return null;
    const accountId = parsed.accountId;
    const self = accountId === selfId;
    return {
      kind: self ? "self" : "dm",
      threadId: accountId,
      title: self ? "Saved Notes" : accountId,
      accountId,
      members: [],
    };
  }

  const groupMatch = pathname.match(/^\/groups\/([^/]+)$/);
  if (groupMatch) {
    const group = groups.find((item) => item.id === groupMatch[1]);
    if (!group) return null;
    return {
      kind: "group",
      threadId: groupThreadKey(group.id),
      title: group.name,
      members: group.members,
      description: `${group.members.length} members`,
    };
  }

  const channelMatch = pathname.match(/^\/servers\/([^/]+)\/([^/]+)$/);
  const serverOnly = pathname.match(/^\/servers\/([^/]+)$/);
  const serverId = channelMatch?.[1] ?? serverOnly?.[1];
  if (!serverId) return null;
  const server = servers.find((item) => item.id === serverId);
  if (!server) return null;
  const channel =
    server.channels.find((item) => item.id === channelMatch?.[2]) ?? server.channels[0] ?? null;
  const group = channel ? groups.find((item) => item.id === channel.groupId) : null;
  const invite = listInvites().find((item) => item.serverId === server.id);
  return {
    kind: "channel",
    threadId: group ? groupThreadKey(group.id) : server.id,
    title: channel ? `${server.name} #${channel.name}` : server.name,
    members: server.members,
    description: `${server.members.length} members`,
    invite: invite ? inviteUrl(invite.code) : null,
  };
}

export function ThreadInspector() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const setInspectorOpen = useShell((state) => state.setInspectorOpen);
  const location = useLocation();
  const target = resolveTarget(
    location.pathname,
    session?.accountId,
    runtime.chat.listGroups(),
    runtime.chat.listServers(),
  );
  const peerProfile = useWalletProfile(target?.accountId);
  const navigate = useNavigate();
  const [tab, setTab] = useState("media");
  const [friend, setFriend] = useState(false);
  const [notify, setNotify] = useState(true);
  const [copied, setCopied] = useState(false);
  const [addDraft, setAddDraft] = useState("");
  const [groupStatus, setGroupStatus] = useState("");
  const [groupError, setGroupError] = useState(false);
  const messages = target ? (threads[target.threadId] ?? []) : [];

  useEffect(() => {
    setTab(target?.kind === "group" || target?.kind === "channel" ? "members" : "media");
    setCopied(false);
    if (session && target) {
      setNotify(notificationsEnabled(session.accountId, target.threadId));
      setFriend(
        target.kind === "dm" && target.accountId
          ? isFriend(session.accountId, target.accountId)
          : false,
      );
    }
  }, [session, target?.accountId, target?.kind, target?.threadId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setInspectorOpen(false);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [setInspectorOpen]);

  const media = useMemo(
    () => messages.filter((message) => message.attachment && isMedia(message.attachment.mime)),
    [messages],
  );
  const files = useMemo(
    () => messages.filter((message) => message.attachment && !isMedia(message.attachment.mime)),
    [messages],
  );
  const payments = useMemo(() => messages.filter((message) => message.amount), [messages]);
  const links = useMemo(() => extractLinks(messages), [messages]);

  if (!session || !target) return null;

  const view = target.accountId ? viewProfile(target.accountId, peerProfile.data ?? null) : null;
  const handle = view ? formatHandle(view.displayName) : target.title;
  const groupLike = target.kind === "group" || target.kind === "channel";
  const tabs = groupLike
    ? (["members", "media", "files", "links"] as const)
    : (["media", "files", "payments"] as const);

  return (
    <>
      <button
        className="inspector-backdrop"
        type="button"
        aria-label="Dismiss inspector"
        onClick={() => setInspectorOpen(false)}
      />
      <aside
        id="conversation-inspector"
        className="inspector-card"
        aria-label="Conversation inspector"
      >
        <button
          className="icon-btn inspector-close"
          type="button"
          aria-label="Close inspector"
          onClick={() => setInspectorOpen(false)}
        >
          ×
        </button>
        <div className="inspector-scroll">
          <div className="inspector-hero">
            <div className="avatar inspector-avatar" aria-hidden="true">
              {handle.slice(0, 1).toUpperCase()}
            </div>
            <div className="thread-header-title">
              <strong>{handle}</strong>
              {(target.kind === "dm" || target.kind === "self") &&
              target.accountId &&
              parseAccountId(target.accountId).ok ? (
                <VerifiedMark />
              ) : null}
            </div>
            {target.accountId ? <small>{target.accountId}</small> : null}
            {target.description ? <p className="note">{target.description}</p> : null}
          </div>

          {target.kind === "group" ? (
            <div className="stack">
              {runtime.chat.listGroups().find((item) => groupThreadKey(item.id) === target.threadId)
                ?.owner === session.accountId ? (
                <form
                  className="row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const parsed = parseAccountId(addDraft);
                    const group = runtime.chat
                      .listGroups()
                      .find((item) => groupThreadKey(item.id) === target.threadId);
                    if (!parsed.ok || !group) {
                      setGroupError(true);
                      setGroupStatus(
                        parsed.ok ? "That group is not on this device." : parsed.message,
                      );
                      return;
                    }
                    void runtime.chat
                      .addGroupMembers(group.id, [parsed.accountId])
                      .then(() => {
                        setAddDraft("");
                        setGroupError(false);
                        setGroupStatus(`Added ${parsed.accountId}.`);
                      })
                      .catch((cause) => {
                        setGroupError(true);
                        setGroupStatus(
                          cause instanceof Error ? cause.message : "Could not add that member.",
                        );
                      });
                  }}
                >
                  <input
                    value={addDraft}
                    onChange={(event) => setAddDraft(event.target.value)}
                    aria-label="Add group member account ID"
                    placeholder="0.0.12345"
                  />
                  <button className="btn compact" type="submit">
                    Add member
                  </button>
                </form>
              ) : null}
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  const group = runtime.chat
                    .listGroups()
                    .find((item) => groupThreadKey(item.id) === target.threadId);
                  if (!group) return;
                  void runtime.chat
                    .leaveGroup(group.id)
                    .then(() => navigate("/groups"))
                    .catch((cause) => {
                      setGroupError(true);
                      setGroupStatus(
                        cause instanceof Error ? cause.message : "Could not leave that group.",
                      );
                    });
                }}
              >
                Leave group
              </button>
              {groupStatus ? (
                <p
                  className={groupError ? "hint err" : "hint"}
                  role={groupError ? "alert" : "status"}
                >
                  {groupStatus}
                </p>
              ) : null}
            </div>
          ) : null}

          {target.kind === "dm" && target.accountId && parseAccountId(target.accountId).ok ? (
            <button
              className="ghost"
              type="button"
              onClick={() => {
                if (friend) unbookmarkFriend(session.accountId, target.accountId!);
                else bookmarkFriend(session.accountId, target.accountId!);
                setFriend(!friend);
              }}
            >
              {friend ? "Unbookmark Friend" : "Bookmark Friend"}
            </button>
          ) : null}

          {target.invite ? (
            <div className="invite-copy">
              <code>{target.invite.replace(/^https:\/\//, "")}</code>
              <button
                className="ghost"
                type="button"
                aria-label="Copy invite"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(target.invite ?? "")
                    .then(() => setCopied(true));
                }}
              >
                Copy
              </button>
              {copied ? (
                <p className="hint" role="status">
                  Copied
                </p>
              ) : null}
            </div>
          ) : null}

          <label className="notify-row">
            <span>Notifications</span>
            <button
              className="switch"
              type="button"
              role="switch"
              aria-label="Notifications"
              aria-checked={notify}
              onClick={() => {
                const next = !notify;
                setNotify(next);
                setNotificationsEnabled(session.accountId, target.threadId, next);
              }}
            />
          </label>

          <div className="inspector-tabs" role="tablist" aria-label="Inspector">
            {tabs.map((item) => (
              <button
                key={item}
                className="inspector-tab"
                type="button"
                role="tab"
                aria-selected={tab === item}
                onClick={() => setTab(item)}
              >
                {item[0]!.toUpperCase() + item.slice(1)}
              </button>
            ))}
          </div>

          {tab === "members" ? (
            <div className="member-roster" aria-label="Member list">
              {target.members.map((accountId) => {
                const group =
                  target.kind === "group"
                    ? runtime.chat
                        .listGroups()
                        .find((item) => groupThreadKey(item.id) === target.threadId)
                    : null;
                return (
                  <div key={accountId} className="member-row">
                    <MemberLine accountId={accountId} />
                    {group &&
                    group.owner === session.accountId &&
                    accountId !== session.accountId ? (
                      <button
                        className="ghost compact"
                        type="button"
                        onClick={() => {
                          void runtime.chat
                            .removeGroupMember(group.id, accountId)
                            .then(() => {
                              setGroupError(false);
                              setGroupStatus(`Removed ${accountId}.`);
                            })
                            .catch((cause) => {
                              setGroupError(true);
                              setGroupStatus(
                                cause instanceof Error
                                  ? cause.message
                                  : "Could not remove that member.",
                              );
                            });
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {tab === "media" ? (
            <div className="stack">
              {media.length === 0 ? <p className="note">No shared media yet.</p> : null}
              {media.map((message, index) => (
                <p key={`${message.from}-${index}`}>{message.attachment?.name}</p>
              ))}
            </div>
          ) : null}
          {tab === "files" ? (
            <div className="stack">
              {media.length + files.length === 0 ? (
                <p className="note">No shared files yet.</p>
              ) : null}
              {[...media, ...files].map((message, index) => (
                <p key={`${message.from}-${index}`}>{message.attachment?.name}</p>
              ))}
            </div>
          ) : null}
          {tab === "payments" ? (
            <div className="stack">
              {payments.length === 0 ? <p className="note">No HBAR payments yet.</p> : null}
              {payments.map((message, index) => (
                <p key={`${message.from}-${index}`}>
                  {paymentReceiptCopy(message.amount ?? "", message.from === session.accountId)}
                </p>
              ))}
            </div>
          ) : null}
          {tab === "links" ? (
            <div className="stack">
              {links.length === 0 ? <p className="note">No links shared yet.</p> : null}
              {links.map((link) => (
                <a key={link} href={link} target="_blank" rel="noopener noreferrer">
                  {link}
                </a>
              ))}
            </div>
          ) : null}
        </div>
      </aside>
    </>
  );
}
