import { Fragment, useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useThreadScroll } from "../hooks/useThreadScroll.js";
import { ThreadLog } from "../components/ThreadLog.js";
import { Link, useNavigate, useParams } from "react-router";
import { COMMUNITY_DESCRIPTION_MAX, COMMUNITY_NAME_MAX, type ServerGroupSummary } from "@gram/api-client";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { ThreadAvatar } from "../components/ConversationSidebar.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { MessageRow, MessageTimeSeparator } from "../components/MessageRow.js";
import { useMobileThreadBack } from "../components/MobileThreadContext.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSplashRelease } from "../state/splash-release.js";
import { ThreadHeader } from "../components/ThreadHeader.js";
import {
  isGroupAdmin,
  isValidGroupAvatarDataUrl,
  resizeImageToAvatarDataUrl,
  resolveGroupDisplay,
} from "../lib/group-settings.js";
import { isServerAdmin, type ServerRecord } from "../lib/servers.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import type { ChatBubble } from "../lib/chat-service.js";
import { confirmIfFramed, isEmbeddedWindow } from "../components/FramedConfirm.js";

const EMPTY_BUBBLES: ChatBubble[] = [];
const EMOJI_PRESETS = ["🏔️", "📚", "🎵", "🚀", "⚡", "🌿", "🎨", "💬", "🏋️", "🌍"];

function BackChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15 5 8 12l7 7"
      />
    </svg>
  );
}

function MegaphoneIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M18.5 4.2a.8.8 0 0 1 1.3.6v12.4a.8.8 0 0 1-1.3.6L13 14.5H7.2l1.4 4.2a.9.9 0 0 1-.9 1.2H6.4a.9.9 0 0 1-.9-.6L3.9 14.5H3.5A1.5 1.5 0 0 1 2 13V9a1.5 1.5 0 0 1 1.5-1.5H13l5.5-3.3Z"
      />
    </svg>
  );
}

function CommunityAvatar({
  community,
  size = "lg",
}: {
  community: ServerRecord;
  size?: "sm" | "lg";
}) {
  const validAvatar =
    community.avatarDataUrl && isValidGroupAvatarDataUrl(community.avatarDataUrl)
      ? community.avatarDataUrl
      : null;
  const cls = size === "lg" ? "community-hero-avatar" : "community-sm-avatar";
  if (validAvatar) {
    return <img src={validAvatar} alt="" className={cls} />;
  }
  return (
    <div className={`${cls} is-fallback`} aria-hidden="true">
      {community.icon || community.name.slice(0, 1).toUpperCase()}
    </div>
  );
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function ServersPage() {
  const { serverId, channelId } = useParams();
  const navigate = useNavigate();
  const mobileBack = useMobileThreadBack();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const sessionCommunities = useSession((state) => state.communities);
  const sessionGroups = useSession((state) => state.groups);
  const threads = useSession((state) => state.threads);
  const threadActivity = useSession((state) => state.threadActivity);
  const groupSettings = useSession((state) => state.groupSettings);
  const mergeThread = useSession((state) => state.mergeThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const threadQuery = useShell((state) => state.threadQuery);

  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [addGroupOpen, setAddGroupOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [inviteModalUrl, setInviteModalUrl] = useState<string | null>(null);
  const [inviteModalCode, setInviteModalCode] = useState<string | null>(null);
  const [inviteRevoked, setInviteRevoked] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusError, setStatusError] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Settings modal state
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editIcon, setEditIcon] = useState<string>("📚");
  const [editAvatar, setEditAvatar] = useState<string | null>(null);
  const settingsFileRef = useRef<HTMLInputElement>(null);

  // Add group modal state
  const [addMode, setAddMode] = useState<"create" | "existing">("create");
  const [newGroupName, setNewGroupName] = useState("");

  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const communities =
    sessionCommunities.length > 0 ? sessionCommunities : runtime.chat.listServers();
  const community = serverId ? (communities.find((item) => item.id === serverId) ?? null) : null;
  const allGroups = sessionGroups.length > 0 ? sessionGroups : runtime.chat.listGroups();

  const isOwner = Boolean(
    community && session && (community.role === "owner" || community.owner === session.accountId),
  );
  const isAdmin = Boolean(
    community &&
      session &&
      (isOwner || community.role === "admin" || isServerAdmin(community, session.accountId)),
  );

  // Refresh community metadata when opening a community home
  useEffect(() => {
    if (!session || !serverId) return;
    void runtime.chat.refreshCommunities?.().catch(() => {});
  }, [runtime.chat, serverId, session]);

  // Close ••• menu on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    function onPointer(event: PointerEvent) {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  // Announcements / channel view resolution
  const activeChannelGroup = channelId
    ? allGroups.find((g) => g.id === channelId) ??
      (community?.channels.find((c) => c.id === channelId)
        ? allGroups.find(
            (g) => g.id === community.channels.find((c) => c.id === channelId)!.groupId,
          )
        : null)
    : null;

  const activeThreadKey = activeChannelGroup ? groupThreadKey(activeChannelGroup.id) : "";
  const bubbles = useSession((state) =>
    activeThreadKey ? (state.threads[activeThreadKey] ?? EMPTY_BUBBLES) : EMPTY_BUBBLES,
  );
  const visibleBubbles = bubbles.filter((bubble) => {
    const needle = threadQuery.trim().toLowerCase();
    if (!needle) return true;
    return `${bubble.text ?? ""} ${bubble.attachment?.name ?? ""}`.toLowerCase().includes(needle);
  });

  const splashReleased = useSplashRelease((state) => state.splashReleased);
  useEffect(() => {
    if (!session || !activeChannelGroup || !splashReleased) return;
    let cancelled = false;
    let running = false;
    let rerun = false;
    const key = groupThreadKey(activeChannelGroup.id);
    const tick = async () => {
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        do {
          rerun = false;
          const loaded = await runtime.chat.loadGroupThread(activeChannelGroup.id);
          if (!cancelled && loaded.length > 0) mergeThread(key, loaded);
        } while (rerun && !cancelled);
      } finally {
        running = false;
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 4000);
    const unsubscribe = runtime.chat.onRealtime(() => {
      void tick();
    });
    const unsubscribeMessage = runtime.chat.onThreadMessage?.((threadKey, bubble) => {
      if (cancelled || threadKey !== key) return;
      mergeThread(key, [bubble]);
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
      unsubscribeMessage?.();
    };
  }, [activeChannelGroup, mergeThread, runtime.chat, session, splashReleased]);

  const threadScroll = useThreadScroll({
    threadKey: activeThreadKey || null,
    messages: visibleBubbles,
    selfId: session?.accountId,
  });

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open communities</h2>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  // Announcements / channel conversation view (/servers/:serverId/:channelId)
  if (community && channelId) {
    const isAnnouncementChannel =
      Boolean(activeChannelGroup?.isAnnouncement) ||
      channelId === community.announcementsConversationId ||
      (community.groups ?? []).some((g) => g.id === channelId && g.isAnnouncement);
    const canPostHere = !isAnnouncementChannel || isAdmin;
    const title = isAnnouncementChannel
      ? "Announcements"
      : (activeChannelGroup?.name ?? "Channel");

    return (
      <div className="stage-stack chat-stage">
        <section className="pane community-channel-pane" aria-label={`${title} in ${community.name}`}>
          <ThreadHeader
            avatar={
              <div className="avatar thread-avatar community-ann-icon" aria-hidden="true">
                <MegaphoneIcon />
              </div>
            }
            title={title}
            subtitle={community.name}
            typingThreadKey={activeThreadKey}
            backTo={`/servers/${community.id}`}
          />
          <ThreadLog
            logRef={threadScroll.logRef}
            showScrollDown={threadScroll.showScrollDown}
            unreadBelow={threadScroll.unreadBelow}
            onJumpToLatest={threadScroll.jumpToLatest}
            className="log"
            role="log"
            aria-live="polite"
          >
            {visibleBubbles.length === 0 ? (
              <div className="community-empty-log">
                <p className="note">
                  {isAnnouncementChannel
                    ? isAdmin
                      ? "Post an announcement for everyone in this community."
                      : "Announcements from community admins will appear here."
                    : "No messages yet."}
                </p>
              </div>
            ) : null}
            {visibleBubbles.map((bubble, index) => {
              const mine = bubble.from === session.accountId;
              return (
                <Fragment key={bubble.id ?? `${bubble.from}-${bubble.sentAt}`}>
                  <MessageTimeSeparator messages={visibleBubbles} index={index} />
                  <MessageRow
                  message={bubble}
                  threadKey={activeThreadKey}
                  mine={mine}
                >
                  {bubble.attachment ? (
                    <AttachmentBubble message={bubble} mine={mine} />
                  ) : (
                    <p className="bubble-text">{bubble.text}</p>
                  )}
                </MessageRow>
                </Fragment>
              );
            })}
          </ThreadLog>

          {canPostHere && activeChannelGroup ? (
            <MessageComposer
              conversationId={activeChannelGroup.id}
              typingThreadKey={activeThreadKey}
              placeholder={isAnnouncementChannel ? "Send an announcement" : "Message"}
              inputAriaLabel={isAnnouncementChannel ? "Announcement message" : "Channel message"}
              allowPayment={false}
              balanceTinybars={null}
              onSendText={async (text) => {
                await runtime.chat.sendGroupText(activeChannelGroup.id, text);
                appendMessage(activeThreadKey, {
                  id: `local-${Date.now()}`,
                  from: session.accountId,
                  text,
                  sentAt: new Date().toISOString(),
                });
              }}
              onSendAttachment={async (file, onProgress) => {
                const bubble = await runtime.chat.sendAttachment(
                  { kind: "group", groupId: activeChannelGroup.id },
                  file,
                  onProgress,
                );
                appendMessage(activeThreadKey, bubble);
              }}
            />
          ) : (
            <div className="community-readonly-bar" role="status" data-testid="announcements-readonly">
              Only admins can post
            </div>
          )}
        </section>
      </div>
    );
  }

  // Fallback when /servers has no serverId selected
  if (!community) {
    return (
      <section className="card stack">
        <h2>Communities</h2>
        <p className="note">
          {communities.length === 0
            ? "You are not in any communities yet. Open New chat to create one."
            : "Select a community from the Chats list."}
        </p>
      </section>
    );
  }

  // Community Home (/servers/:serverId) — layout matches Refs 13 & 18
  const serverGroups: ServerGroupSummary[] = community.groups ?? [];
  const announcementSummary =
    serverGroups.find((g) => g.isAnnouncement) ??
    (community.announcementsConversationId
      ? {
          id: community.announcementsConversationId,
          topicId: null,
          name: "Announcements",
          avatarHash: null,
          isAnnouncement: true,
          memberCount: community.memberCount ?? 1,
          isMember: true,
          isPending: false,
          role: community.role ?? "member",
        }
      : null);

  const memberGroups = serverGroups.filter((g) => !g.isAnnouncement && g.isMember);
  const otherGroups = serverGroups.filter((g) => !g.isAnnouncement && !g.isMember);

  // Standalone groups where caller is owner/admin and not already in a community
  const attachableGroups = allGroups.filter(
    (g) =>
      g.kind === "group" &&
      !g.isAnnouncement &&
      !g.serverId &&
      isGroupAdmin(g, session.accountId),
  );

  function openSettings() {
    if (!community) return;
    setEditName(community.name);
    setEditDesc(community.description ?? "");
    setEditIcon(community.icon ?? "📚");
    setEditAvatar(community.avatarDataUrl ?? null);
    setMenuOpen(false);
    setSettingsOpen(true);
  }

  async function handleSaveSettings(event: FormEvent) {
    event.preventDefault();
    if (!community || !editName.trim()) return;
    setBusyAction("settings");
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.updateCommunity?.(community.id, {
        name: editName.trim(),
        description: editDesc.trim(),
        icon: editAvatar ? null : editIcon,
        avatar: editAvatar,
      });
      setSettingsOpen(false);
      setStatusMessage("Community updated.");
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not update community.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeInvite() {
    if (!community || !inviteModalCode) return;
    if (isEmbeddedWindow() && !(await confirmIfFramed("Revoke this invite link?"))) return;
    setBusyAction("revoke-invite");
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.revokeInvite?.(community.id, inviteModalCode);
      setInviteRevoked(true);
      setInviteCopied(false);
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not revoke invite.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCreateInvite() {
    if (!community) return;
    if (isEmbeddedWindow() && !(await confirmIfFramed(`Create an invite link for ${community.name}?`))) return;
    setMenuOpen(false);
    setBusyAction("invite");
    setStatusMessage("");
    setStatusError(false);
    try {
      const { invite, url } = await runtime.chat.createInvite(community.id);
      setInviteModalUrl(url);
      setInviteModalCode(invite.code);
      setInviteRevoked(false);
      setInviteCopied(false);
      try {
        await navigator.clipboard.writeText(url);
        setInviteCopied(true);
      } catch {
        // Clipboard may be unavailable in headless environments.
      }
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not create invite.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleLeave() {
    if (!community) return;
    if (!(await confirmIfFramed("Leave this community?"))) return;
    setMenuOpen(false);
    setBusyAction("leave");
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.leaveCommunity?.(community.id);
      navigate("/chats", { replace: true });
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not leave community.");
      setBusyAction(null);
    }
  }

  async function handleDelete() {
    if (!community) return;
    setBusyAction("delete");
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.deleteCommunity?.(community.id);
      setDeleteConfirmOpen(false);
      navigate("/chats", { replace: true });
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not delete community.");
      setBusyAction(null);
    }
  }

  async function handleCreateGroupInCommunity(event: FormEvent) {
    event.preventDefault();
    if (!community || !newGroupName.trim()) return;
    setBusyAction("add-group");
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.createCommunityGroup?.(community.id, newGroupName.trim());
      setNewGroupName("");
      setAddGroupOpen(false);
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not create group.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAttachExistingGroup(groupId: string) {
    if (!community) return;
    if (isEmbeddedWindow()) {
      const groupName = allGroups.find((g) => g.id === groupId)?.name;
      const question = groupName
        ? `Add ${groupName} to ${community.name}?`
        : `Add this group to ${community.name}?`;
      if (!(await confirmIfFramed(question))) return;
    }
    setBusyAction(`attach-${groupId}`);
    setStatusMessage("");
    setStatusError(false);
    try {
      await runtime.chat.attachGroupToCommunity?.(community.id, groupId);
      setAddGroupOpen(false);
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not add group.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleJoinOtherGroup(groupId: string) {
    if (!community) return;
    setBusyAction(`join-${groupId}`);
    setStatusMessage("");
    setStatusError(false);
    try {
      const res = await runtime.chat.joinCommunityGroup?.(community.id, groupId);
      setStatusMessage(
        res?.status === "member"
          ? "You are already a member of this group."
          : "Join request sent. An admin's device will add you automatically.",
      );
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not join group.");
    } finally {
      setBusyAction(null);
    }
  }

  async function onPickSettingsPhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await resizeImageToAvatarDataUrl(file);
      setEditAvatar(dataUrl);
    } catch (cause) {
      setStatusError(true);
      setStatusMessage(cause instanceof Error ? cause.message : "Could not process image.");
    }
  }

  function previewTextFor(convId: string, fallback: string): { preview: string; stamp: string } {
    const key = groupThreadKey(convId);
    const msgs = threads[key] ?? [];
    const last = msgs[msgs.length - 1];
    if (last) {
      return {
        preview: last.text || last.attachment?.name || fallback,
        stamp: formatShortTime(last.sentAt ?? last.consensusTimestamp),
      };
    }
    const act = threadActivity[key];
    if (act && act.messageCount > 0) {
      return {
        preview:
          act.messageCount === 1
            ? "Encrypted message"
            : `${act.messageCount} encrypted messages`,
        stamp: formatShortTime(act.lastMessageAt),
      };
    }
    return { preview: fallback, stamp: formatShortTime(community?.createdAt) };
  }

  const annPreview = announcementSummary
    ? previewTextFor(
        announcementSummary.id,
        isAdmin ? "Welcome to your community!" : "Admin announcements",
      )
    : null;

  return (
    <div className="stage-stack chat-stage">
      <section className="pane community-home" aria-label={`${community.name} community`} data-testid="community-home">
        {/* Top bar: back button + ••• menu */}
        <header className="community-home-topbar">
          <button
            type="button"
            className="icon-btn community-round-btn"
            aria-label="Back to chats"
            onClick={() => (mobileBack ? mobileBack() : navigate("/chats"))}
          >
            <BackChevronIcon />
          </button>

          <div className="community-menu-wrap" ref={menuRef}>
            <button
              type="button"
              className="icon-btn community-round-btn"
              aria-label="Community options"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              •••
            </button>
            {menuOpen ? (
              <div id={menuId} className="community-menu" role="menu" aria-label="Community options">
                {isAdmin ? (
                  <>
                    <button type="button" role="menuitem" onClick={openSettings}>
                      Settings
                    </button>
                    <button type="button" role="menuitem" onClick={() => void handleCreateInvite()}>
                      Invite
                    </button>
                  </>
                ) : null}
                {!isOwner ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="is-danger"
                    onClick={() => void handleLeave()}
                  >
                    Leave community
                  </button>
                ) : null}
                {isOwner ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="is-danger"
                    onClick={() => {
                      setMenuOpen(false);
                      setDeleteConfirmOpen(true);
                    }}
                  >
                    Delete community
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </header>

        <div className="community-home-scroll">
          {/* Hero: photo/emoji + name + "Community" */}
          <div className="community-hero">
            <CommunityAvatar community={community} size="lg" />
            <div className="community-hero-copy">
              <h1 className="community-hero-name">{community.name}</h1>
              <span className="community-hero-label">
                Community{community.memberCount ? ` · ${community.memberCount} ${community.memberCount === 1 ? "member" : "members"}` : ""}
              </span>
              {community.description ? (
                <p className="community-hero-desc">{community.description}</p>
              ) : null}
            </div>
          </div>

          {statusMessage ? (
            <p className={`hint community-status${statusError ? " err" : ""}`} role="status">
              {statusMessage}
            </p>
          ) : null}

          {inviteModalUrl ? (
            <div className="community-invite-banner" role="region" aria-label="Community invite link">
              <div className="community-invite-banner-top">
                <strong>{inviteCopied ? "Invite link copied" : "Community invite link"}</strong>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => setInviteModalUrl(null)}
                >
                  Dismiss
                </button>
              </div>
              {inviteRevoked ? (
                <p className="hint" role="status">
                  This invite link has been revoked and can no longer be used.
                </p>
              ) : (
                <code className="community-invite-url">{inviteModalUrl}</code>
              )}
              {isAdmin && inviteModalCode && !inviteRevoked ? (
                <button
                  type="button"
                  className="btn ghost sm community-invite-revoke"
                  disabled={busyAction === "revoke-invite"}
                  onClick={() => void handleRevokeInvite()}
                >
                  Revoke invite link
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Announcements row */}
          {announcementSummary ? (
            <div className="community-section">
              <Link
                className="community-group-row community-ann-row"
                to={`/servers/${community.id}/${announcementSummary.id}`}
                data-testid="community-announcements-row"
              >
                <div className="community-ann-badge" aria-hidden="true">
                  <MegaphoneIcon />
                </div>
                <span className="community-group-copy">
                  <span className="community-group-top">
                    <b>Announcements</b>
                    {annPreview?.stamp ? (
                      <time className="thread-row-stamp">{annPreview.stamp}</time>
                    ) : null}
                  </span>
                  <small>{annPreview?.preview}</small>
                </span>
              </Link>
            </div>
          ) : null}

          {/* Groups you're in */}
          <div className="community-section" data-testid="community-member-groups">
            <h2 className="community-section-title">Groups you&apos;re in</h2>
            {memberGroups.length === 0 ? (
              <p className="note community-empty-note">You haven&apos;t joined any groups yet.</p>
            ) : (
              <div className="community-group-list">
                {memberGroups.map((srvGroup) => {
                  const local = allGroups.find((g) => g.id === srvGroup.id);
                  const display = local
                    ? resolveGroupDisplay(local, groupSettings[local.id])
                    : { name: srvGroup.name ?? "Group", avatarDataUrl: null };
                  const prev = previewTextFor(
                    srvGroup.id,
                    `Welcome to the group: ${display.name}`,
                  );
                  return (
                    <Link
                      key={srvGroup.id}
                      className="community-group-row"
                      to={`/groups/${srvGroup.id}`}
                    >
                      <ThreadAvatar imageUrl={display.avatarDataUrl} label={display.name} />
                      <span className="community-group-copy">
                        <span className="community-group-top">
                          <b>{display.name}</b>
                          {prev.stamp ? <time className="thread-row-stamp">{prev.stamp}</time> : null}
                        </span>
                        <small>{prev.preview}</small>
                      </span>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>

          {/* Other groups members can join */}
          <div className="community-section" data-testid="community-other-groups">
            {otherGroups.length > 0 ? (
              <>
                <h2 className="community-section-title">Other groups</h2>
                <div className="community-group-list">
                  {otherGroups.map((srvGroup) => {
                    const label = srvGroup.name ?? "Group";
                    const joining = busyAction === `join-${srvGroup.id}`;
                    return (
                      <div key={srvGroup.id} className="community-group-row is-joinable">
                        <ThreadAvatar label={label} />
                        <span className="community-group-copy">
                          <b>{label}</b>
                          <small>
                            {srvGroup.memberCount}{" "}
                            {srvGroup.memberCount === 1 ? "member" : "members"}
                          </small>
                        </span>
                        {srvGroup.isPending ? (
                          <span className="community-pending-pill">Requested</span>
                        ) : (
                          <button
                            type="button"
                            className="btn sm community-join-btn"
                            disabled={joining}
                            onClick={() => void handleJoinOtherGroup(srvGroup.id)}
                          >
                            {joining ? "Joining…" : "Join"}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <p className="community-other-empty">
                Other groups added to the community will appear here. Community members can join
                these groups.
              </p>
            )}
          </div>
        </div>

        {/* Sticky bottom "+ Add group" CTA for admins/owners (Ref 18) */}
        {isAdmin ? (
          <div className="community-home-footer">
            <button
              type="button"
              className="btn community-cta-pill"
              data-testid="community-add-group-btn"
              onClick={() => {
                setAddMode("create");
                setNewGroupName("");
                setAddGroupOpen(true);
              }}
            >
              + Add group
            </button>
          </div>
        ) : null}

        {/* Settings modal */}
        {settingsOpen ? (
          <div className="new-chat-layer is-open">
            <div className="new-chat-backdrop" onClick={() => setSettingsOpen(false)} />
            <div className="new-chat-sheet community-modal" role="dialog" aria-modal="true" aria-label="Community settings">
              <form className="community-form" onSubmit={handleSaveSettings}>
                <div className="community-sheet-topbar">
                  <button
                    type="button"
                    className="icon-btn new-chat-round-btn"
                    aria-label="Close settings"
                    onClick={() => setSettingsOpen(false)}
                  >
                    ×
                  </button>
                  <h2 className="new-chat-title">Community settings</h2>
                  <span className="new-chat-titlebar-spacer" aria-hidden="true" />
                </div>
                <div className="community-form-body">
                  <div className="community-avatar-picker">
                    <div className="community-avatar-preview">
                      {editAvatar ? (
                        <img src={editAvatar} alt="" className="community-avatar-img" />
                      ) : (
                        <span className="community-avatar-emoji">{editIcon}</span>
                      )}
                    </div>
                    <div className="community-emoji-grid">
                      {EMOJI_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className={`community-emoji-btn${!editAvatar && editIcon === preset ? " is-selected" : ""}`}
                          onClick={() => {
                            setEditAvatar(null);
                            setEditIcon(preset);
                          }}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    <div className="community-picker-actions">
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => settingsFileRef.current?.click()}
                      >
                        Upload photo
                      </button>
                      {editAvatar ? (
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => setEditAvatar(null)}
                        >
                          Remove photo
                        </button>
                      ) : null}
                    </div>
                    <input
                      ref={settingsFileRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="sr-only"
                      onChange={(e) => void onPickSettingsPhoto(e)}
                    />
                  </div>
                  <input
                    type="text"
                    className="community-name-input"
                    aria-label="Community name"
                    maxLength={COMMUNITY_NAME_MAX}
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                  />
                  <textarea
                    className="community-desc-input"
                    aria-label="Community description"
                    rows={3}
                    maxLength={COMMUNITY_DESCRIPTION_MAX}
                    value={editDesc}
                    onChange={(e) => setEditDesc(e.target.value)}
                  />
                </div>
                <div className="community-sheet-footer">
                  <button
                    type="submit"
                    className="btn community-cta-pill"
                    disabled={busyAction === "settings" || !editName.trim()}
                  >
                    {busyAction === "settings" ? "Saving…" : "Save changes"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        ) : null}

        {/* Add group modal (Create new OR Add existing standalone group) */}
        {addGroupOpen ? (
          <div className="new-chat-layer is-open">
            <div className="new-chat-backdrop" onClick={() => setAddGroupOpen(false)} />
            <div className="new-chat-sheet community-modal" role="dialog" aria-modal="true" aria-label="Add group to community">
              <div className="community-form">
                <div className="community-sheet-topbar">
                  <button
                    type="button"
                    className="icon-btn new-chat-round-btn"
                    aria-label="Close add group"
                    onClick={() => setAddGroupOpen(false)}
                  >
                    ×
                  </button>
                  <h2 className="new-chat-title">Add group</h2>
                  <span className="new-chat-titlebar-spacer" aria-hidden="true" />
                </div>
                <div className="community-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={addMode === "create"}
                    className={`community-tab${addMode === "create" ? " is-active" : ""}`}
                    onClick={() => setAddMode("create")}
                  >
                    Create new group
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={addMode === "existing"}
                    className={`community-tab${addMode === "existing" ? " is-active" : ""}`}
                    onClick={() => setAddMode("existing")}
                  >
                    Add existing group
                  </button>
                </div>

                {addMode === "create" ? (
                  <form className="community-form-body" onSubmit={handleCreateGroupInCommunity}>
                    <input
                      type="text"
                      className="community-name-input"
                      placeholder="Group name"
                      aria-label="New group name"
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn community-cta-pill"
                      disabled={busyAction === "add-group" || !newGroupName.trim()}
                    >
                      {busyAction === "add-group" ? "Creating…" : "Create group"}
                    </button>
                  </form>
                ) : (
                  <div className="community-form-body">
                    {attachableGroups.length === 0 ? (
                      <p className="note">
                        No standalone groups where you are an admin are available to add.
                      </p>
                    ) : (
                      <div className="community-group-list">
                        {attachableGroups.map((g) => {
                          const display = resolveGroupDisplay(g, groupSettings[g.id]);
                          const attaching = busyAction === `attach-${g.id}`;
                          return (
                            <div key={g.id} className="community-group-row is-joinable">
                              <ThreadAvatar imageUrl={display.avatarDataUrl} label={display.name} />
                              <span className="community-group-copy">
                                <b>{display.name}</b>
                                <small>{g.members.length} members</small>
                              </span>
                              <button
                                type="button"
                                className="btn sm community-join-btn"
                                disabled={attaching}
                                onClick={() => void handleAttachExistingGroup(g.id)}
                              >
                                {attaching ? "Adding…" : "Add"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : null}

        {/* Owner-only delete confirmation dialog */}
        {deleteConfirmOpen ? (
          <div className="new-chat-layer is-open">
            <div className="new-chat-backdrop" onClick={() => setDeleteConfirmOpen(false)} />
            <div
              className="new-chat-sheet community-confirm-modal"
              role="dialog"
              aria-modal="true"
              aria-label="Delete community confirmation"
            >
              <div className="community-confirm-body">
                <h3>Delete {community.name}?</h3>
                <p className="note">
                  This removes the community and its Announcements channel. Member groups remain
                  available as standalone chats.
                </p>
                <div className="community-confirm-actions">
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={busyAction === "delete"}
                    onClick={() => setDeleteConfirmOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn community-danger-btn"
                    disabled={busyAction === "delete"}
                    onClick={() => void handleDelete()}
                  >
                    {busyAction === "delete" ? "Deleting…" : "Delete community"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
