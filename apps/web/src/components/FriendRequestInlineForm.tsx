import { useRef, useState } from "react";
import { FRIEND_REQUEST_INTRO_MAX } from "@gram/api-client";

export function FriendRequestInlineForm({
  targetLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  targetLabel: string;
  busy: boolean;
  onSubmit: (introMessage: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [intro, setIntro] = useState("");
  // Synchronous in-flight guard: rapid double submits land before React re-renders `disabled`.
  const submitInFlight = useRef(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || submitInFlight.current) return;
    submitInFlight.current = true;
    try {
      await onSubmit(intro);
    } finally {
      submitInFlight.current = false;
    }
  }

  return (
    <form
      className="friend-request-form"
      aria-label={`Send friend request to ${targetLabel}`}
      onSubmit={(event) => void handleSubmit(event)}
    >
      <label className="friend-request-label">
        <span className="sr-only">Optional intro message</span>
        <textarea
          className="friend-request-input"
          value={intro}
          onChange={(event) => setIntro(event.target.value)}
          maxLength={FRIEND_REQUEST_INTRO_MAX}
          rows={2}
          disabled={busy}
          aria-label="Optional intro message"
          placeholder="Add an optional intro message..."
        />
      </label>
      <div className="friend-request-form-footer">
        <span className="friend-request-count" aria-live="polite">
          {intro.length}/{FRIEND_REQUEST_INTRO_MAX}
        </span>
        <div className="friend-request-form-actions">
          <button className="ghost compact" type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button className="btn compact" type="submit" disabled={busy}>
            Send request
          </button>
        </div>
      </div>
    </form>
  );
}
