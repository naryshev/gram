import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatBubble } from "../lib/chat-service.js";
import {
  formatMessageClock,
  QUICK_REACTIONS,
  sentAtFromBubble,
  tombstoneCopy,
} from "../lib/message-ux.js";
import { useSession } from "../state/session.js";

export function MessageRow({
  threadKey,
  message,
  mine,
  children,
}: {
  threadKey: string;
  message: ChatBubble;
  mine: boolean;
  children: ReactNode;
}) {
  const deleteMessage = useSession((state) => state.deleteMessage);
  const toggleReaction = useSession((state) => state.toggleReaction);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const reactions = message.reactions?.filter((reaction) => reaction.accounts.length > 0) ?? [];
  const stamp = formatMessageClock(message.deleted ? message.deletedAt : sentAtFromBubble(message));

  useEffect(() => {
    if (!menuOpen) return;
    const first = wrapRef.current?.querySelector<HTMLElement>(
      '[role="menuitem"], [data-reaction]',
    );
    first?.focus();
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuOpen(false);
        wrapRef.current?.querySelector<HTMLElement>(".message-actions")?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  if (message.systemEvent) {
    return (
      <div className="message-tombstone message-system-event" role="status">
        {stamp ? <time className="message-tombstone-stamp">{stamp}</time> : null}
        <p className="message-tombstone-copy">{message.systemEvent.text}</p>
      </div>
    );
  }

  if (message.deleted) {
    return (
      <div className="message-tombstone">
        {stamp ? <time className="message-tombstone-stamp">{stamp}</time> : null}
        <p className="message-tombstone-copy">{tombstoneCopy(message.deletedBy ?? message.from)}</p>
      </div>
    );
  }

  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    const items = [
      ...(wrapRef.current?.querySelectorAll<HTMLElement>('[data-reaction], [role="menuitem"]') ??
        []),
    ];
    if (items.length === 0) return;
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    }
  }

  const actions = (
    <div className="message-actions-wrap" ref={wrapRef}>
      <button
        className="message-actions"
        type="button"
        aria-label="Message actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        onClick={() => setMenuOpen((open) => !open)}
      >
        ⋯
      </button>
      {menuOpen ? (
        <div
          className={`message-menu${mine ? " me" : ""}`}
          id={menuId}
          role="menu"
          aria-label="Message actions"
          onKeyDown={onMenuKey}
        >
          <div className="message-menu-reactions" role="group" aria-label="Quick reactions">
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                data-reaction=""
                aria-label={`React with ${emoji}`}
                onClick={() => {
                  toggleReaction(threadKey, message, emoji);
                  setMenuOpen(false);
                }}
              >
                {emoji}
              </button>
            ))}
          </div>
          <button
            className="message-menu-delete"
            type="button"
            role="menuitem"
            onClick={() => {
              deleteMessage(threadKey, message);
              setMenuOpen(false);
            }}
          >
            Delete
          </button>
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      className={`message-row${mine ? " me" : ""}${reactions.length > 0 ? " has-reactions" : ""}`}
    >
      {stamp ? (
        <time className="message-stamp" dateTime={message.sentAt ?? message.consensusTimestamp}>
          {stamp}
        </time>
      ) : null}
      <div className="message-row-body">
        {mine ? actions : null}
        <div className="message-bubble-wrap">
          {children}
          {reactions.length > 0 ? (
            <div className="reaction-cluster" aria-label="Message reactions">
              {reactions.map((reaction) => (
                <button
                  key={reaction.emoji}
                  className="reaction-badge"
                  type="button"
                  aria-label={`${reaction.emoji} reaction`}
                  onClick={() => toggleReaction(threadKey, message, reaction.emoji)}
                >
                  <span aria-hidden="true">{reaction.emoji}</span>
                  {reaction.accounts.length > 1 ? <span>{reaction.accounts.length}</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        {mine ? null : actions}
      </div>
    </div>
  );
}
