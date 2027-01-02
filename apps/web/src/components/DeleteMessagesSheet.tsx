import { useEffect } from "react";
import type { Message } from "../lib/message-actions.js";

export function DeleteMessagesSheet({
  messages,
  canDeleteForEveryone,
  busy = false,
  onDeleteForEveryone,
  onDeleteForMe,
  onClose,
}: {
  messages: Message[] | null;
  canDeleteForEveryone: boolean;
  busy?: boolean;
  onDeleteForEveryone(): Promise<void> | void;
  onDeleteForMe(): void;
  onClose(): void;
}) {
  const open = Boolean(messages && messages.length > 0);
  const count = messages?.length ?? 0;

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const title = count === 1 ? "Delete 1 message?" : `Delete ${count} messages?`;
  const everyoneLabel =
    count === 1 ? "Delete for everyone" : `Delete ${count} for everyone`;
  const meLabel = count === 1 ? "Delete for me" : `Delete ${count} for me`;

  return (
    <div
      className="delete-sheet-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="delete-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-sheet-title"
        data-testid="delete-messages-sheet"
      >
        <div className="delete-sheet-header">
          <h2 id="delete-sheet-title" className="delete-sheet-title">
            {title}
          </h2>
          <button
            type="button"
            className="delete-sheet-close"
            aria-label="Close delete dialog"
            disabled={busy}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="delete-sheet-actions">
          {canDeleteForEveryone ? (
            <button
              type="button"
              className="delete-sheet-option danger"
              disabled={busy}
              onClick={() => void onDeleteForEveryone()}
            >
              {busy ? "Deleting…" : everyoneLabel}
            </button>
          ) : null}
          <button
            type="button"
            className="delete-sheet-option danger"
            disabled={busy}
            onClick={onDeleteForMe}
          >
            {meLabel}
          </button>
        </div>

        <button
          type="button"
          className="delete-sheet-cancel"
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
