import { confirmIfFramed, isEmbeddedWindow } from "./FramedConfirm.js";
import { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { parseAccountId } from "../lib/account.js";
import { listFriends, mergedFriendsList } from "../lib/friends.js";
import type { GroupRecord } from "../lib/groups.js";
import { useSession } from "../state/session.js";
import { GramIcon } from "./GramIcons.js";
import { useRuntime } from "./RuntimeProvider.js";

type View = "menu" | "friends" | "link";

/**
 * Share sheet for community group chats (attached groups and General).
 * "Add friends" uses the same add-member flow as the old invite panel
 * (allowPending: true, so members without a KeyPackage go through pending members).
 * "Create join link" creates a community invite targeting this group.
 */
export function GroupShareSheet({
  group,
  accountId,
  onClose,
}: {
  group: GroupRecord;
  accountId: string;
  onClose: () => void;
}) {
  const runtime = useRuntime();
  const titleId = useId();
  const sessionAccount = useSession((state) => state.session?.accountId ?? null);
  const friendRequests = useSession((state) => state.friendRequests);
  const profiles = useSession((state) => state.profiles);
  const [view, setView] = useState<View>("menu");
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const friends = useMemo(() => {
    const own = sessionAccount === accountId;
    const all = own ? mergedFriendsList(accountId, friendRequests.friends) : listFriends(accountId);
    return all
      .filter(
        (friend) =>
          parseAccountId(friend.accountId).ok &&
          friend.accountId !== accountId &&
          !group.members.includes(friend.accountId),
      )
      .map((friend) => ({
        accountId: friend.accountId,
        label:
          friend.nickname ||
          (own ? profiles[friend.accountId]?.displayName : null) ||
          friend.accountId,
      }));
  }, [accountId, group.members, sessionAccount, friendRequests.friends, profiles]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function toggle(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  async function addSelected() {
    if (selected.length === 0 || busy) return;
    setBusy(true);
    setStatus("");
    setError(false);
    try {
      const updated = await runtime.chat.addGroupMembers(group.id, selected, { allowPending: true });
      const pending = runtime.chat.listPendingGroupMembers?.(group.id) ?? [];
      const added = selected.filter((id) => updated.members.includes(id)).length;
      const queued = selected.filter(
        (id) => !updated.members.includes(id) && pending.includes(id),
      ).length;
      const parts: string[] = [];
      if (added > 0) parts.push(`Added ${added} ${added === 1 ? "friend" : "friends"}.`);
      if (queued > 0) {
        parts.push(
          `${queued} ${queued === 1 ? "friend is" : "friends are"} pending until they can be added.`,
        );
      }
      setStatus(parts.join(" ") || "No changes.");
      setSelected([]);
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Could not add those friends.");
    } finally {
      setBusy(false);
    }
  }

  async function createLink() {
    if (!group.serverId || busy) return;
    if (isEmbeddedWindow() && !(await confirmIfFramed(`Create an invite link for ${group.name}?`))) return;
    setBusy(true);
    setStatus("");
    setError(false);
    try {
      const { url } = await runtime.chat.createInvite(group.serverId, {
        targetConversationId: group.id,
      });
      setLink(url);
      setCopied(false);
      setView("link");
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Could not create a join link.");
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function shareLink() {
    if (!link) return;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "Join on Gram", url: link });
        return;
      } catch {
        // Fall back to copying.
      }
    }
    await copyLink();
  }

  const title = view === "friends" ? "Add friends" : view === "link" ? "Join link" : "Share group";

  return createPortal(
    <div className="new-chat-layer is-open group-share-layer" data-testid="group-share-layer">
      <div className="new-chat-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        className="new-chat-sheet community-sheet group-share-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="group-share-sheet"
      >
        <div className="new-chat-sheet-inner community-sheet-inner group-share-sheet-inner">
          <div className="community-sheet-topbar">
            {view !== "menu" ? (
              <button
                type="button"
                className="icon-btn new-chat-round-btn"
                aria-label="Back to share options"
                onClick={() => {
                  setView("menu");
                  setStatus("");
                }}
              >
                <GramIcon name="back" />
              </button>
            ) : (
              <span className="new-chat-titlebar-spacer" aria-hidden="true" />
            )}
            <h2 id={titleId} className="new-chat-title">
              {title}
            </h2>
            <button
              type="button"
              className="icon-btn new-chat-round-btn"
              aria-label="Close share sheet"
              onClick={onClose}
            >
              ×
            </button>
          </div>

          <div className="group-share-body">
            {view === "menu" ? (
              <div className="group-share-options">
                <button
                  type="button"
                  className="group-share-option"
                  onClick={() => setView("friends")}
                >
                  <GramIcon name="account" size={22} />
                  <span>
                    <b>Add friends</b>
                    <small>Pick friends to add to this group</small>
                  </span>
                </button>
                <button
                  type="button"
                  className="group-share-option"
                  disabled={busy}
                  onClick={() => void createLink()}
                >
                  <GramIcon name="share" size={22} />
                  <span>
                    <b>Create join link</b>
                    <small>People may need approval to join.</small>
                  </span>
                </button>
              </div>
            ) : null}

            {view === "friends" ? (
              <div className="group-share-friends" aria-label="Friends">
                {friends.length === 0 ? (
                  <p className="note">No friends to add yet.</p>
                ) : (
                  <ul className="group-share-friend-list">
                    {friends.map((friend) => {
                      const checked = selected.includes(friend.accountId);
                      return (
                        <li key={friend.accountId}>
                          <label className={`group-share-friend${checked ? " is-selected" : ""}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggle(friend.accountId)}
                            />
                            <span className="group-share-friend-copy">
                              <b>{friend.label}</b>
                              {friend.label !== friend.accountId ? (
                                <small>{friend.accountId}</small>
                              ) : null}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <button
                  type="button"
                  className="btn primary group-share-add"
                  disabled={busy || selected.length === 0}
                  onClick={() => void addSelected()}
                >
                  {selected.length > 1 ? `Add ${selected.length} friends` : "Add"}
                </button>
              </div>
            ) : null}

            {view === "link" && link ? (
              <div
                className="community-invite-banner group-share-link"
                role="region"
                aria-label="Community invite link"
              >
                <div className="community-invite-banner-top">
                  <strong>{copied ? "Invite link copied" : "Community invite link"}</strong>
                </div>
                <code className="community-invite-url">{link}</code>
                <p className="note">Expires in 24 hours or after 25 joins.</p>
                <div className="group-share-link-actions">
                  <button type="button" className="btn ghost sm" onClick={() => void copyLink()}>
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <button type="button" className="btn ghost sm" onClick={() => void shareLink()}>
                    Share
                  </button>
                </div>
              </div>
            ) : null}

            {status ? (
              <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
                {status}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
