import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ChatBubble } from "../lib/chat-service.js";
import { formatMessageClock, sentAtFromBubble, tombstoneCopy } from "../lib/message-ux.js";
import { clearReplyQuote, setReplyQuote, useReplyQuote } from "../lib/reply-quote.js";
import { useSession } from "../state/session.js";
import { copyMessageText, MessageContextMenu } from "./MessageContextMenu.js";

const LONG_PRESS_MS = 400;
const LONG_PRESS_MOVE_PX = 10;

function ReplyQuoteBanner({ threadKey, owner }: { threadKey: string; owner: ChatBubble }) {
  const stored = useReplyQuote(threadKey);
  const quote =
    stored && (stored.message === owner || (owner.id !== undefined && stored.message.id === owner.id))
      ? stored
      : null;
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!quote) {
      setHost(null);
      return;
    }
    const composer = document.querySelector<HTMLElement>(".composer");
    if (!composer || !composer.parentElement) return;
    const slot = document.createElement("div");
    slot.className = "reply-quote-slot";
    composer.parentElement.insertBefore(slot, composer);
    setHost(slot);
    return () => slot.remove();
  }, [quote]);
  if (!quote || !host) return null;
  const who = quote.message.from;
  return createPortal(
    <div className="reply-quote-banner" role="status" aria-label="Replying to message">
      <div>
        <strong>Replying to {who}</strong>
        <span>{quote.message.text ?? (quote.message.amount ? `${quote.message.amount} HBAR` : "Attachment")}</span>
      </div>
      <button type="button" aria-label="Cancel reply" onClick={() => clearReplyQuote()}>
        ×
      </button>
    </div>,
    host,
  );
}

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
  const [pressing, setPressing] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const pressTimer = useRef<number | null>(null);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const reactions = message.reactions?.filter((reaction) => reaction.accounts.length > 0) ?? [];
  const stamp = formatMessageClock(message.deleted ? message.deletedAt : sentAtFromBubble(message));

  const clearPress = () => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    pressStart.current = null;
    setPressing(false);
  };

  useEffect(() => () => clearPress(), []);

  const openMenu = (trigger: HTMLElement | null) => {
    triggerRef.current = trigger;
    setMenuOpen(true);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (event.pointerType === "mouse") return; // desktop uses right-click or the ⋯ button
    longPressed.current = false;
    pressStart.current = { x: event.clientX, y: event.clientY };
    setPressing(true);
    pressTimer.current = window.setTimeout(() => {
      pressTimer.current = null;
      longPressed.current = true;
      setPressing(false);
      try {
        navigator.vibrate?.(12);
      } catch {
        // Vibration is optional.
      }
      openMenu(bubbleRef.current);
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pressStart.current;
    if (!start) return;
    if (
      Math.abs(event.clientX - start.x) > LONG_PRESS_MOVE_PX ||
      Math.abs(event.clientY - start.y) > LONG_PRESS_MOVE_PX
    ) {
      clearPress();
    }
  };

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

  const actions = (
    <div className="message-actions-wrap" ref={wrapRef}>
      <button
        className="message-actions"
        type="button"
        aria-label="Message actions"
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        onClick={(event) => openMenu(event.currentTarget)}
      >
        ⋯
      </button>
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
        <div
          className={`message-bubble-wrap${pressing ? " mcm-pressing" : ""}`}
          ref={bubbleRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={clearPress}
          onPointerCancel={clearPress}
          onPointerLeave={clearPress}
          onContextMenu={(event) => {
            event.preventDefault();
            clearPress();
            openMenu(bubbleRef.current);
          }}
          onClickCapture={(event) => {
            if (longPressed.current) {
              event.preventDefault();
              event.stopPropagation();
              longPressed.current = false;
            }
          }}
        >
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
      {menuOpen ? (
        <MessageContextMenu
          message={message}
          anchor={bubbleRef.current?.querySelector<HTMLElement>(".bubble, .pay-receipt") ?? bubbleRef.current}
          mine={mine}
          returnFocus={triggerRef.current}
          onClose={() => setMenuOpen(false)}
          onReply={(msg) => setReplyQuote(threadKey, msg)}
          onCopy={(msg) => void copyMessageText(msg)}
          onReact={(msg, emoji) => toggleReaction(threadKey, msg, emoji)}
          onDelete={(msgs) => {
            for (const msg of msgs) deleteMessage(threadKey, msg);
          }}
          moreDetails={stamp ? <time dateTime={message.sentAt ?? message.consensusTimestamp}>Sent {stamp}</time> : undefined}
        />
      ) : null}
      <ReplyQuoteBanner threadKey={threadKey} owner={message} />
    </div>
  );
}
