import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Message } from "../lib/message-actions.js";

export function MessageEditBar({
  message,
  busy = false,
  error = "",
  onCancel,
  onSave,
}: {
  message: Message;
  busy?: boolean;
  error?: string;
  onCancel(): void;
  onSave(newText: string): Promise<void> | void;
}) {
  const [draft, setDraft] = useState(message.text ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(message.text ?? "");
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [message]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    void onSave(trimmed);
  }

  return (
    <div className="composer-shell edit-bar-shell" data-testid="message-edit-bar">
      <div className="edit-bar-preview">
        <span className="edit-bar-label">Editing message</span>
        <span className="edit-bar-original">{message.text}</span>
      </div>
      <form className="composer-bar edit-bar" onSubmit={submit}>
        <button
          type="button"
          className="edit-bar-cancel"
          aria-label="Cancel edit"
          disabled={busy}
          onClick={onCancel}
        >
          ✕
        </button>
        <input
          ref={inputRef}
          className="composer-input edit-bar-input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
          maxLength={280}
          autoComplete="off"
          aria-label="Edit message"
          placeholder="Edit message"
          disabled={busy}
        />
        <button
          type="submit"
          className="edit-bar-save"
          aria-label="Save edit"
          disabled={busy || draft.trim().length === 0}
        >
          ✓
        </button>
      </form>
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
