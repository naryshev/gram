import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { useGramDeviceActive } from "../hooks/useGramDeviceActive.js";
import { parseAccountId } from "../lib/account.js";
import type { AttachDesc } from "../lib/attachments.js";
import type { ChatBubble } from "../lib/chat-service.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import { bookmarkFriend, isFriend, unbookmarkFriend } from "../lib/friends.js";
import {
  isGroupAdmin,
  resizeImageToAvatarDataUrl,
  resolveGroupDisplay,
  type GroupSettingsStore,
} from "../lib/group-settings.js";
import type { GroupRecord } from "../lib/groups.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { inviteUrl, listInvites } from "../lib/servers.js";
import { isThreadMuted } from "../lib/thread-prefs.js";
import { groupThreadKey, useSession, type GroupSettingsEventInput } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { GroupInvitePanel } from "./GroupInvitePanel.js";
import { VerifiedMark } from "./VerifiedMark.js";
import { confirmIfFramed, runAfterFramedConfirmation } from "./FramedConfirm.js";

const URL_RE = /https?:\/\/[^\s]+/gi;

type InspectorKind = "dm" | "self" | "group" | "channel";

interface InspectorTarget {
  kind: InspectorKind;
  threadId: string;
  title: string;
  accountId?: string;
  group?: GroupRecord;
  avatarUrl?: string | null;
  about?: string;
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
    if (message.deleted || message.systemEvent) continue;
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

export function paymentReceiptCopy(
  amount: string,
  mine: boolean,
  status: string = "confirmed",
): string {
  if (status === "sending") return "Sending payment…";
  if (status === "pending" || status === "confirming") return `${amount} ℏ · Still confirming`;
  if (status === "unverified") return `${amount} ℏ · Unverified`;
  if (status === "failed" || status === "rejected") return `${amount} ℏ · Failed`;
  return `${amount} ℏ ${mine ? "sent" : "received"} · Confirmed`;
}

function isMedia(mime: string | undefined): boolean {
  return Boolean(mime && /^(image|video|audio)\//.test(mime));
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function mediaKindLabel(mime: string): string {
  if (mime.startsWith("image/")) return "Photo";
  if (mime.startsWith("video/")) return "Video";
  if (mime.startsWith("audio/")) return "Audio";
  return "Media";
}

function MemberLine({
  accountId,
  isAdmin,
  pending,
}: {
  accountId: string;
  isAdmin?: boolean;
  pending?: boolean;
}) {
  const profile = useWalletProfile(accountId);
  const openProfileCard = useShell((state) => state.openProfileCard);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const parsed = parseAccountId(accountId);
  const gramDeviceActive = useGramDeviceActive(parsed.ok ? parsed.accountId : undefined);
  const body = (
    <>
      <div className="avatar thread-avatar" aria-hidden="true">
        {handle.slice(0, 1).toUpperCase()}
      </div>
      <div>
        <div className="profile-footer-handle">
          <b>{handle}</b>
          {gramDeviceActive ? <VerifiedMark tone="gold" /> : null}
          {isAdmin ? <span className="admin-pill">Admin</span> : null}
        </div>
        <small>{accountId}</small>
        {pending ? (
          <small className="pending-member-status">Invited — joins when they next open Gram</small>
        ) : null}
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
  groupSettings: GroupSettingsStore,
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
      title: self ? "You" : accountId,
      accountId,
      members: [],
    };
  }

  const groupMatch = pathname.match(/^\/groups\/([^/]+)$/);
  if (groupMatch) {
    const group = groups.find((item) => item.id === groupMatch[1]);
    if (!group) return null;
    const display = resolveGroupDisplay(group, groupSettings[group.id]);
    return {
      kind: "group",
      threadId: groupThreadKey(group.id),
      title: display.name,
      group,
      avatarUrl: display.avatarDataUrl,
      about: display.about,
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
  const threadPrefs = useSession((state) => state.threadPrefs);
  const groupSettings = useSession((state) => state.groupSettings);
  const setThreadMuted = useSession((state) => state.setThreadMuted);
  const updateGroupSettings = useSession((state) => state.updateGroupSettings);
  const setInspectorOpen = useShell((state) => state.setInspectorOpen);
  const location = useLocation();
  const target = resolveTarget(
    location.pathname,
    session?.accountId,
    runtime.chat.listGroups(),
    runtime.chat.listServers(),
    groupSettings,
  );
  const peerProfile = useWalletProfile(target?.accountId);
  const navigate = useNavigate();
  const [tab, setTab] = useState("media");
  const [friend, setFriend] = useState(false);
  const [copied, setCopied] = useState(false);
  const [groupStatus, setGroupStatus] = useState("");
  const [groupError, setGroupError] = useState(false);

  // Group settings form state
  const [editName, setEditName] = useState("");
  const [editAbout, setEditAbout] = useState("");
  const [settingsStatus, setSettingsStatus] = useState("");
  const [settingsError, setSettingsError] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  /**
   * Photo chosen (string) or removed (null) but not saved yet. undefined = unchanged.
   * Saved together with the name and About by "Save changes".
   */
  const [draftPhoto, setDraftPhoto] = useState<string | null | undefined>(undefined);
  const [savingSettings, setSavingSettings] = useState(false);
  const [pendingMembers, setPendingMembers] = useState<string[]>([]);

  // Media preview state
  const [previewItem, setPreviewItem] = useState<AttachDesc | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewStatus, setPreviewStatus] = useState("");
  const [previewError, setPreviewError] = useState(false);

  const messages = target ? (threads[target.threadId] ?? []) : [];

  useEffect(() => {
    setTab(target?.kind === "group" || target?.kind === "channel" ? "members" : "media");
    setCopied(false);
    setSettingsStatus("");
    setSettingsError(false);
    setPreviewItem(null);
    setPreviewUrl(null);
    setPreviewStatus("");
    setPreviewError(false);
    setDraftPhoto(undefined);
    if (session && target) {
      setFriend(
        target.kind === "dm" && target.accountId
          ? isFriend(session.accountId, target.accountId)
          : false,
      );
    }
  }, [session, target?.accountId, target?.kind, target?.threadId]);

  useEffect(() => {
    if (target?.kind === "group") {
      setEditName(target.title);
      setEditAbout(target.about ?? "");
    }
  }, [target?.about, target?.kind, target?.threadId, target?.title]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (previewItem) {
          setPreviewItem(null);
          return;
        }
        setInspectorOpen(false);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [previewItem, setInspectorOpen]);

  const pendingGroupId = target?.kind === "group" ? target.group?.id : undefined;
  const pendingMembersKey = target?.members.join(",") ?? "";
  useEffect(() => {
    if (!pendingGroupId) {
      setPendingMembers([]);
      return;
    }
    const read = () => {
      const list = runtime.chat.listPendingGroupMembers?.(pendingGroupId) ?? [];
      setPendingMembers((previous) =>
        previous.length === list.length && previous.every((item, index) => item === list[index])
          ? previous
          : [...list],
      );
    };
    read();
    const offGroups = runtime.chat.onGroups?.(() => read());
    const offRealtime = runtime.chat.onRealtime?.(() => read());
    return () => {
      offGroups?.();
      offRealtime?.();
    };
  }, [runtime, pendingGroupId, pendingMembersKey]);

  const media = useMemo(
    () =>
      messages.filter(
        (message) => !message.deleted && message.attachment && isMedia(message.attachment.mime),
      ),
    [messages],
  );
  const files = useMemo(
    () =>
      messages.filter(
        (message) => !message.deleted && message.attachment && !isMedia(message.attachment.mime),
      ),
    [messages],
  );
  const payments = useMemo(
    () => messages.filter((message) => !message.deleted && message.amount),
    [messages],
  );
  const links = useMemo(() => extractLinks(messages), [messages]);

  const heroGramDeviceActive = useGramDeviceActive(
    target && (target.kind === "dm" || target.kind === "self") ? target.accountId : undefined,
  );

  if (!session || !target) return null;

  const view = target.accountId ? viewProfile(target.accountId, peerProfile.data ?? null) : null;
  const handle = view ? formatHandle(view.displayName) : target.title;
  const notify = !isThreadMuted(session.accountId, target.threadId, threadPrefs);
  const activeGroup = target.group;
  const previewPhoto =
    draftPhoto === undefined ? (target?.avatarUrl ?? null) : draftPhoto;
  const admin = Boolean(activeGroup && isGroupAdmin(activeGroup, session.accountId));
  const tabs =
    target.kind === "group"
      ? (["members", "settings", "media", "files", "links"] as const)
      : target.kind === "channel"
        ? (["members", "media", "files", "links"] as const)
        : (["media", "files", "payments"] as const);

  async function handleAvatarChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !activeGroup || !admin) return;
    setSettingsError(false);
    setSettingsStatus("Preparing group photo…");
    try {
      const dataUrl = await resizeImageToAvatarDataUrl(file);
      setDraftPhoto(dataUrl);
      setSettingsStatus("Photo ready. Save changes to apply it.");
    } catch (cause) {
      setSettingsError(true);
      setSettingsStatus(cause instanceof Error ? cause.message : "Could not update group photo.");
    }
  }

  function handleAvatarRemove() {
    if (!activeGroup || !admin) return;
    setDraftPhoto(null);
    setSettingsError(false);
    setSettingsStatus("Photo will be removed. Save changes to apply it.");
  }

  async function handleSaveGroupSettings(event: FormEvent) {
    event.preventDefault();
    if (!activeGroup || !admin || !target || savingSettings) return;
    const nextName = editName.trim();
    const nextAbout = editAbout.trim();
    if (!nextName) {
      setSettingsError(true);
      setSettingsStatus("Group name cannot be empty.");
      return;
    }
    const events: GroupSettingsEventInput[] = [];
    const nameChanged = nextName !== target.title;
    if (nameChanged) {
      events.push({ kind: "group-name", value: nextName });
    }
    if (nextAbout !== (target.about ?? "")) {
      events.push({ kind: "group-about", value: nextAbout });
    }
    const savedPhoto = target.avatarUrl ?? null;
    const photoChanged = draftPhoto !== undefined && draftPhoto !== savedPhoto;
    if (photoChanged) {
      events.push({ kind: draftPhoto ? "group-avatar-updated" : "group-avatar-removed" });
    }
    if (events.length === 0) {
      setSettingsError(false);
      setSettingsStatus("No changes to save.");
      return;
    }
    setSavingSettings(true);
    try {
      let savedName = nextName;
      if (nameChanged && runtime.chat.renameGroup) {
        try {
          const renamed = await runtime.chat.renameGroup(activeGroup.id, nextName);
          if (renamed?.name) savedName = renamed.name;
        } catch (cause) {
          setSettingsError(true);
          setSettingsStatus(cause instanceof Error ? cause.message : "Could not rename group.");
          return;
        }
      }
      let photoProblem = "";
      if (photoChanged) {
        const nextPhoto = draftPhoto ?? null;
        if (runtime.chat.setGroupPhoto) {
          try {
            // Persist locally and deliver to the other members over the group topic.
            await runtime.chat.setGroupPhoto(activeGroup.id, nextPhoto);
          } catch (cause) {
            // Keep the admin's photo on this device even if delivery failed.
            updateGroupSettings(activeGroup.id, { avatarDataUrl: nextPhoto });
            photoProblem =
              cause instanceof Error ? cause.message : "Could not send the photo to members.";
          }
        } else {
          updateGroupSettings(activeGroup.id, { avatarDataUrl: nextPhoto });
        }
        setDraftPhoto(undefined);
      }
      updateGroupSettings(
        activeGroup.id,
        nameChanged ? { name: savedName, about: nextAbout } : { about: nextAbout },
        events,
      );
      if (photoProblem) {
        setSettingsError(true);
        setSettingsStatus(`Saved on this device, but members may not see it yet: ${photoProblem}`);
        return;
      }
      setSettingsError(false);
      setSettingsStatus("Group settings saved.");
    } finally {
      setSavingSettings(false);
    }
  }

  async function openMediaPreview(attachment: AttachDesc) {
    setPreviewItem(attachment);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
    setPreviewError(false);
    if (!runtime.chat.blobStoreConfigured()) {
      setPreviewStatus(MISSING_BLOB_STORE_NOTICE);
      return;
    }
    try {
      setPreviewStatus("Decrypting preview…");
      const bytes = await runtime.chat.downloadAttachment(attachment);
      const blob = new Blob(
        [bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer],
        { type: attachment.mime },
      );
      setPreviewUrl(URL.createObjectURL(blob));
      setPreviewStatus("");
    } catch (cause) {
      setPreviewError(true);
      setPreviewStatus(cause instanceof Error ? cause.message : "Preview could not be loaded.");
    }
  }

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
            {target.avatarUrl ? (
              <img className="avatar inspector-avatar" src={target.avatarUrl} alt="" />
            ) : (
              <div className="avatar inspector-avatar" aria-hidden="true">
                {handle.slice(0, 1).toUpperCase()}
              </div>
            )}
            <div className="thread-header-title">
              <strong>{handle}</strong>
              {(target.kind === "dm" || target.kind === "self") &&
              target.accountId &&
              parseAccountId(target.accountId).ok ? (
                heroGramDeviceActive ? <VerifiedMark tone="gold" /> : null
              ) : null}
            </div>
            {target.accountId ? <small>{target.accountId}</small> : null}
            {target.description ? <p className="note">{target.description}</p> : null}
            {target.kind === "group" && target.about ? (
              <p className="inspector-about">{target.about}</p>
            ) : null}
          </div>

          {target.kind === "group" && activeGroup ? (
            <div className="stack">
              {admin &&
              !(
                activeGroup.serverId &&
                activeGroup.kind === "group" &&
                !activeGroup.isAnnouncement
              ) ? (
                <GroupInvitePanel group={activeGroup} accountId={session.accountId} compact />
              ) : null}
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  void (async () => {
                    if (!(await confirmIfFramed("Leave this group?"))) return;
                    void runtime.chat
                    .leaveGroup(activeGroup.id)
                    .then(() => navigate("/groups"))
                    .catch((cause) => {
                      setGroupError(true);
                      setGroupStatus(
                        cause instanceof Error ? cause.message : "Could not leave that group.",
                      );
                    });
                  })();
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
                const accountId = target.accountId!;
                runAfterFramedConfirmation(
                  friend
                    ? `Remove ${accountId} from your bookmarked friends?`
                    : `Bookmark ${accountId} as a friend?`,
                  () => {
                    if (friend) unbookmarkFriend(session.accountId, accountId);
                    else bookmarkFriend(session.accountId, accountId);
                    setFriend(!friend);
                  },
                );
              }}
            >
              {friend ? "Unbookmark friend" : "Bookmark friend"}
            </button>
          ) : null}

          {target.invite ? (
            <div className="invite-copy">
              <code>{target.invite}</code>
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(target.invite ?? "").catch(() => undefined);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy invite"}
              </button>
            </div>
          ) : null}

          <div className="notify-row">
            <span>Notifications</span>
            <button
              className="ghost"
              type="button"
              role="switch"
              aria-checked={notify}
              aria-label="Notifications"
              onClick={() => setThreadMuted(target.threadId, notify)}
            >
              {notify ? "On" : "Muted"}
            </button>
          </div>

          <div className="inspector-tabs" role="tablist" aria-label="Conversation sections">
            {tabs.map((item) => (
              <button
                key={item}
                className="inspector-tab"
                type="button"
                role="tab"
                aria-selected={tab === item}
                onClick={() => setTab(item)}
              >
                {item[0]?.toUpperCase()}
                {item.slice(1)}
              </button>
            ))}
          </div>

          {tab === "members" ? (
            <div className="stack" aria-label="Member list">
              {target.kind === "group"
                ? pendingMembers.map((member) => (
                    <div key={`pending-${member}`} className="row pending-member">
                      <MemberLine accountId={member} pending />
                      {admin && activeGroup ? (
                        <button
                          className="ghost"
                          type="button"
                          onClick={() => {
                            runtime.chat.cancelPendingGroupMember?.(activeGroup.id, member);
                            setPendingMembers((previous) =>
                              previous.filter((item) => item !== member),
                            );
                          }}
                        >
                          Cancel invite
                        </button>
                      ) : null}
                    </div>
                  ))
                : null}
              {target.members.map((member) => {
                const canRemove = Boolean(activeGroup && admin && member !== session.accountId);
                return (
                  <div key={member} className="row">
                    <MemberLine
                      accountId={member}
                      isAdmin={Boolean(activeGroup && activeGroup.owner === member)}
                    />
                    {canRemove && activeGroup ? (
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => {
                          void (async () => {
                            if (!(await confirmIfFramed(`Remove ${member} from this group?`))) return;
                            void runtime.chat
                            .removeGroupMember(activeGroup.id, member)
                            .then(() => {
                              setGroupError(false);
                              setGroupStatus(`Removed ${member}.`);
                            })
                            .catch((cause) => {
                              setGroupError(true);
                              setGroupStatus(
                                cause instanceof Error
                                  ? cause.message
                                  : "Could not remove that member.",
                              );
                            });
                          })();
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

          {tab === "settings" && target.kind === "group" && activeGroup ? (
            <div className="stack group-settings-panel" aria-label="Group settings">
              <div className="group-settings-role">
                {admin ? (
                  <span className="admin-pill">Admin</span>
                ) : (
                  <p className="note">Only the group admin can edit group settings.</p>
                )}
              </div>

              {admin ? (
                <>
                  <div className="group-avatar-editor">
                    {previewPhoto ? (
                      <img className="avatar group-avatar-preview" src={previewPhoto} alt="" />
                    ) : (
                      <div className="avatar group-avatar-preview" aria-hidden="true">
                        {handle.slice(0, 1).toUpperCase()}
                      </div>
                    )}
                    <div className="group-avatar-actions">
                      <input
                        ref={avatarInputRef}
                        className="composer-file"
                        type="file"
                        accept="image/*"
                        aria-label="Upload group photo"
                        onChange={(event) => void handleAvatarChange(event)}
                      />
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => avatarInputRef.current?.click()}
                      >
                        Change photo
                      </button>
                      {previewPhoto ? (
                        <button
                          className="ghost"
                          type="button"
                          onClick={() => handleAvatarRemove()}
                        >
                          Remove photo
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <form className="stack" onSubmit={(event) => void handleSaveGroupSettings(event)}>
                    <label className="group-field">
                      <span>Group name</span>
                      <input
                        value={editName}
                        onChange={(event) => setEditName(event.target.value)}
                        maxLength={64}
                        aria-label="Edit group name"
                        placeholder="Group name"
                      />
                    </label>
                    <label className="group-field">
                      <span>About</span>
                      <textarea
                        value={editAbout}
                        onChange={(event) => setEditAbout(event.target.value)}
                        maxLength={280}
                        rows={3}
                        aria-label="Group about"
                        placeholder="Add a description for this group…"
                      />
                    </label>
                    <button className="btn compact" type="submit" disabled={savingSettings}>
                      Save changes
                    </button>
                  </form>
                </>
              ) : (
                <div className="stack group-readonly">
                  <div className="group-readonly-field">
                    <small>Group name</small>
                    <strong>{target.title}</strong>
                  </div>
                  <div className="group-readonly-field">
                    <small>About</small>
                    <p>{target.about || "No description yet."}</p>
                  </div>
                  <div className="group-readonly-field">
                    <small>Admin</small>
                    <code>{activeGroup.owner}</code>
                  </div>
                </div>
              )}

              {settingsStatus ? (
                <p
                  className={settingsError ? "hint err" : "hint"}
                  role={settingsError ? "alert" : "status"}
                >
                  {settingsStatus}
                </p>
              ) : null}
            </div>
          ) : null}

          {tab === "media" ? (
            <div className="stack">
              {media.length === 0 ? <p className="note">No shared media yet.</p> : null}
              {media.length > 0 ? (
                <div className="inspector-media-grid" aria-label="Shared media">
                  {media.map((message, index) => {
                    const desc = message.attachment!;
                    return (
                      <button
                        key={desc.id || `${message.from}-${index}`}
                        className="inspector-media-tile"
                        type="button"
                        onClick={() => void openMediaPreview(desc)}
                      >
                        <span className="inspector-media-kind">{mediaKindLabel(desc.mime)}</span>
                        <strong className="inspector-media-name">{desc.name}</strong>
                        <small>{formatByteSize(desc.size)}</small>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {previewItem ? (
                <div className="inspector-media-preview" role="region" aria-label="Media preview">
                  <div className="inspector-media-preview-head">
                    <strong>{previewItem.name}</strong>
                    <button className="ghost" type="button" onClick={() => setPreviewItem(null)}>
                      Close preview
                    </button>
                  </div>
                  {previewUrl && previewItem.mime.startsWith("image/") ? (
                    <img className="inspector-media-img" src={previewUrl} alt={previewItem.name} />
                  ) : null}
                  {previewUrl && previewItem.mime.startsWith("video/") ? (
                    <video className="inspector-media-img" src={previewUrl} controls />
                  ) : null}
                  {previewUrl && previewItem.mime.startsWith("audio/") ? (
                    <audio src={previewUrl} controls />
                  ) : null}
                  {previewStatus ? (
                    <p
                      className={previewError ? "hint err" : "hint"}
                      role={previewError ? "alert" : "status"}
                    >
                      {previewStatus}
                    </p>
                  ) : null}
                </div>
              ) : null}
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
