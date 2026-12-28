import { useMemo, useState, type FormEvent } from "react";
import { parseAccountId } from "../lib/account.js";
import { listFriends } from "../lib/friends.js";
import { formatInviteExpiryLocal, GROUP_INVITE_EXPIRY_COPY } from "../lib/group-invites.js";
import type { GroupRecord } from "../lib/groups.js";
import type { InviteRecord } from "../lib/servers.js";
import { useRuntime } from "./RuntimeProvider.js";

export function GroupInvitePanel({
  group,
  accountId,
  compact = false,
}: {
  group: GroupRecord;
  accountId: string;
  compact?: boolean;
}) {
  const runtime = useRuntime();
  const friends = useMemo(
    () => listFriends(accountId).filter((friend) => !group.members.includes(friend.accountId)),
    [accountId, group.members],
  );
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [invite, setInvite] = useState<InviteRecord | null>(null);
  const [inviteUrl, setInviteUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const isOwner = group.owner === accountId;

  async function addMember(raw: string) {
    const parsed = parseAccountId(raw);
    if (!parsed.ok) {
      setError(true);
      setStatus(parsed.message);
      return;
    }
    setBusy(true);
    try {
      await runtime.chat.addGroupMembers(group.id, [parsed.accountId]);
      setDraft("");
      setError(false);
      setStatus(`Added ${parsed.accountId}.`);
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Could not add that member.");
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    await addMember(draft);
  }

  async function createLink() {
    setBusy(true);
    try {
      const created = await runtime.chat.createGroupInvite(group.id);
      setInvite(created.invite);
      setInviteUrl(created.url);
      setCopied(false);
      setError(false);
      setStatus("");
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Could not create an invite link.");
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      setError(false);
    } catch {
      setCopied(false);
      setError(true);
      setStatus("Copy failed");
    }
  }

  if (!isOwner) return null;

  return (
    <section
      className={`stack group-invite-panel${compact ? " compact" : ""}`}
      aria-label="Invite people"
    >
      <h3>Invite people</h3>
      <p className="note">
        Add a native <strong>0.0.x</strong> wallet now, or share a link that expires in 3 days.
      </p>

      <form className="stack" onSubmit={(event) => void onSubmit(event)}>
        <label className="group-field">
          <span>In-app invite</span>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="Add group member account ID"
            placeholder="0.0.12345"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </label>
        <button className="btn compact" type="submit" disabled={busy}>
          Add member
        </button>
      </form>

      {friends.length > 0 ? (
        <div className="stack" aria-label="Invite from Friends">
          <p className="note">Or pick from Friends</p>
          {friends.map((friend) => (
            <button
              key={friend.accountId}
              className="ghost"
              type="button"
              disabled={busy}
              onClick={() => void addMember(friend.accountId)}
            >
              Add {friend.nickname || friend.accountId}
            </button>
          ))}
        </div>
      ) : null}

      <div className="stack">
        <button className="ghost" type="button" disabled={busy} onClick={() => void createLink()}>
          Create invite link
        </button>
        {invite && inviteUrl ? (
          <div className="invite-copy stack">
            <code>{inviteUrl}</code>
            <p className="note">
              {GROUP_INVITE_EXPIRY_COPY}
              {formatInviteExpiryLocal(invite.expiresAt)
                ? ` · ${formatInviteExpiryLocal(invite.expiresAt)}`
                : ""}
            </p>
            <button className="ghost" type="button" onClick={() => void copyLink()}>
              {copied ? "Copied" : "Copy invite"}
            </button>
            <span className="hint" role="status">
              {copied ? "Copied" : ""}
            </span>
          </div>
        ) : null}
      </div>

      {status ? (
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {status}
        </p>
      ) : null}
    </section>
  );
}
