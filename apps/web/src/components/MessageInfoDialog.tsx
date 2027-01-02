import { useEffect } from "react";
import type { Message } from "../lib/message-actions.js";
import { formatMessageClock, sentAtFromBubble } from "../lib/message-ux.js";
import { readReceiptsEnabled, seenByForMessage, useTopicReceipts } from "../lib/read-receipts.js";
import { useSession } from "../state/session.js";

function formatFullTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = iso.includes("T") ? new Date(iso) : new Date(Number(iso.split(".")[0]) * 1000);
  if (Number.isNaN(date.getTime())) return formatMessageClock(iso);
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function MessageInfoDialog({
  message,
  onClose,
  threadKey,
}: {
  message: Message | null;
  onClose(): void;
  /** "group:<id>" for groups, or the peer account for a DM. */
  threadKey?: string;
}) {
  useEffect(() => {
    if (!message) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [message, onClose]);

  const myAccountId = useSession((state) => state.session?.accountId ?? null);
  const groups = useSession((state) => state.groups);
  useTopicReceipts(message?.topicId);
  if (!message) return null;
  const matchingGroup = threadKey?.startsWith("group:")
    ? groups.find((g) => g.id === threadKey.slice("group:".length))
    : message.topicId
      ? groups.find((g) => g.topicId === message.topicId)
      : undefined;
  // N-R2-2: only current members count. Groups use their member list; DMs allow only the
  // peer; an unresolved group allows nobody rather than every stored receipt.
  const isGroupThread = threadKey ? threadKey.startsWith("group:") : Boolean(matchingGroup);
  const allowedMembers: readonly string[] = matchingGroup
    ? matchingGroup.members
    : isGroupThread
      ? []
      : threadKey
        ? [threadKey]
        : message.from !== myAccountId
          ? [message.from]
          : [];
  const seenBy = seenByForMessage(message, message.topicId, myAccountId, allowedMembers);

  const history = message.editHistory ?? [];

  return (
    <div
      className="delete-sheet-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="message-info-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="message-info-title"
        data-testid="message-info-dialog"
      >
        <div className="delete-sheet-header">
          <h2 id="message-info-title" className="delete-sheet-title">
            Message info
          </h2>
          <button
            type="button"
            className="delete-sheet-close"
            aria-label="Close message info"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <dl className="message-info-meta">
          <div>
            <dt>Sender</dt>
            <dd>{message.from}</dd>
          </div>
          <div>
            <dt>Sent</dt>
            <dd>{formatFullTime(sentAtFromBubble(message))}</dd>
          </div>
          {readReceiptsEnabled() && seenBy.length > 0 ? (
            <div data-testid="message-info-seen-by">
              <dt>Seen by ({seenBy.length})</dt>
              <dd>{seenBy.join(", ")}</dd>
            </div>
          ) : null}
          {message.editedAt && !message.deleted ? (
            <div>
              <dt>Last edited</dt>
              <dd>
                {formatFullTime(message.editedAt)} (rev {message.editRev ?? history.length})
              </dd>
            </div>
          ) : null}
        </dl>

        {message.deleted ? (
          <div className="message-info-section" data-testid="message-info-deletion">
            <h3>Deletion record</h3>
            <p className="note">
              Deleted by <strong>{message.deletedBy ?? message.from}</strong>
              {message.deletedAt ? ` at ${formatFullTime(message.deletedAt)}` : ""}
              {message.deletedScope === "me" ? " (only on this device)" : " (for everyone)"}.
            </p>
            <p className="note">Original message content and edit history have been purged.</p>
          </div>
        ) : history.length > 0 ? (
          <div className="message-info-section" data-testid="message-info-history">
            <h3>Edit history ({history.length} versions)</h3>
            <ol className="message-info-revisions">
              {history.map((entry) => (
                <li key={entry.rev} className="message-info-revision">
                  <div className="message-info-revision-head">
                    <strong>{entry.rev === 0 ? "Original" : `Revision ${entry.rev}`}</strong>
                    <time>{formatFullTime(entry.editedAt)}</time>
                  </div>
                  <p className="message-info-revision-text">{entry.text}</p>
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <p className="note">This message has not been edited.</p>
        )}
      </div>
    </div>
  );
}
