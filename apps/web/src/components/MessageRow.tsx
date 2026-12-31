import { useRuntime } from "./RuntimeProvider.js";
import { retryOutboxItem } from "../lib/send-outbox.js";
import { openHashPackApp } from "../adapters/wallet-connect.js";
import { resolveReceiptState, useTopicReceipts } from "../lib/read-receipts.js";
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ChatBubble } from "../lib/chat-service.js";
import type { MessageActionCallbacks } from "../lib/message-actions.js";
import { deletedPlaceholderCopy, formatMessageClock, sentAtFromBubble } from "../lib/message-ux.js";
import { formatGroupTime, groupTimestampAt } from "../lib/message-time.js";
import { clearReplyQuote, setReplyQuote, useReplyQuote } from "../lib/reply-quote.js";
import { useSession } from "../state/session.js";
import {
  copyMessageText,
  isCoarsePointer,
  MessageContextMenu,
  useCoarsePointer,
} from "./MessageContextMenu.js";
import { GramIcon } from "./GramIcons.js";

export function MessageTimeSeparator({
  messages,
  index,
}: {
  messages: readonly ChatBubble[];
  index: number;
}) {
  const date = groupTimestampAt(messages, index);
  if (!date) return null;
  return (
    <time
      className="message-time-separator"
      data-testid="message-time-separator"
      dateTime={date.toISOString()}
    >
      {formatGroupTime(date)}
    </time>
  );
}

const LONG_PRESS_MS = 400;
const LONG_PRESS_MOVE_PX = 10;

function ReplyQuoteBanner({ threadKey, owner }: { threadKey: string; owner: ChatBubble }) {
  const stored = useReplyQuote(threadKey);
  const quote =
    stored &&
    (stored.message === owner || (owner.id !== undefined && stored.message.id === owner.id))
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
        <span>
          {quote.message.text ?? (quote.message.amount ? `${quote.message.amount} HBAR` : "Attachment")}
        </span>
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
  actions,
  selectionMode = false,
  selected = false,
  onToggleSelect,
  onQueueRetried,
  children,
}: {
  threadKey: string;
  message: ChatBubble;
  mine: boolean;
  actions?: Partial<MessageActionCallbacks>;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: (msg: ChatBubble) => void;
  onQueueRetried?: () => void;
  children: ReactNode;
}) {
  const currentAccountId = useSession((state) => state.session?.accountId ?? null);
  const deleteMessage = useSession((state) => state.deleteMessage);
  const toggleReaction = useSession((state) => state.toggleReaction);
  const runtime = useRuntime();
  const [menuOpen, setMenuOpen] = useState(false);
  const coarse = useCoarsePointer();
  const [menuKind, setMenuKind] = useState<{ mobile: boolean; mode: "actions" | "reactions" }>({
    mobile: false,
    mode: "actions",
  });
  const [pressing, setPressing] = useState(false);
  useTopicReceipts(message.topicId);
  const wrapRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const pressTimer = useRef<number | null>(null);
  const pressStart = useRef<{ x: number; y: number } | null>(null);
  const longPressed = useRef(false);
  const reactions = message.reactions?.filter((reaction) => reaction.accounts.length > 0) ?? [];
  const sentStamp = formatMessageClock(sentAtFromBubble(message));
  const edited = Boolean(message.editedAt);

  const clearPress = () => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    pressStart.current = null;
    setPressing(false);
  };

  useEffect(() => () => clearPress(), []);

  const openMenu = (
    trigger: HTMLElement | null,
    mode: "actions" | "reactions" = "actions",
    touch = false,
  ) => {
    if (selectionMode) return;
    triggerRef.current = trigger;
    setMenuKind({ mobile: coarse || isCoarsePointer() || touch, mode });
    setMenuOpen(true);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (selectionMode) return;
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
      openMenu(bubbleRef.current, "actions", event.pointerType === "touch");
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
        {sentStamp ? <time className="message-tombstone-stamp">{sentStamp}</time> : null}
        <p className="message-tombstone-copy">{message.systemEvent.text}</p>
      </div>
    );
  }

  const checkbox = selectionMode ? (
    <button
      type="button"
      className={`selection-checkbox${selected ? " is-selected" : ""}`}
      role="checkbox"
      aria-checked={selected}
      aria-label={selected ? "Deselect message" : "Select message"}
      onClick={(event) => {
        event.stopPropagation();
        onToggleSelect?.(message);
      }}
    >
      {selected ? <span aria-hidden="true">✓</span> : null}
    </button>
  ) : null;

  if (message.deleted) {
    const placeholder = deletedPlaceholderCopy(message, currentAccountId);
    return (
      <div
        className={`message-row is-deleted${mine ? " me" : ""}${selectionMode ? " is-selecting" : ""}${selected ? " is-selected" : ""}`}
        data-testid="deleted-message-row"
        onClick={selectionMode ? () => onToggleSelect?.(message) : undefined}
      >
        {checkbox}
        <div className="message-row-body">
          <div className="message-bubble-wrap">
            <div className={`bubble bubble-deleted${mine ? " me" : ""}`}>
              <span className="bubble-deleted-copy">{placeholder}</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const canEdit =
    mine && typeof message.text === "string" && !message.attachment && !message.amount;

  const menuTrigger = selectionMode ? null : (
    <div
      className={`message-actions-wrap${coarse ? " is-touch" : ""}${menuOpen ? " is-open" : ""}`}
      ref={wrapRef}
      role="group"
      aria-label="Message options"
    >
      <button
        className="message-actions"
        type="button"
        aria-label="Message actions"
        title="Message actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen && menuKind.mode === "actions"}
        onClick={(event) => {
          if (menuOpen && menuKind.mode === "actions") setMenuOpen(false);
          else openMenu(event.currentTarget);
        }}
      >
        <GramIcon name="moreVertical" size={18} />
      </button>
      {!coarse ? (
        <>
          <button
            className="message-actions"
            type="button"
            aria-label="Reply"
            title="Reply"
            onClick={() => setReplyQuote(threadKey, message)}
          >
            <GramIcon name="reply" size={18} />
          </button>
          <button
            className="message-actions"
            type="button"
            aria-label="Add reaction"
            title="Add reaction"
            aria-haspopup="dialog"
            aria-expanded={menuOpen && menuKind.mode === "reactions"}
            onClick={(event) => openMenu(event.currentTarget, "reactions")}
          >
            <GramIcon name="smile" size={18} />
          </button>
        </>
      ) : null}
    </div>
  );

  return (
    <div
      className={`message-row${mine ? " me" : ""}${reactions.length > 0 ? " has-reactions" : ""}${selectionMode ? " is-selecting" : ""}${selected ? " is-selected" : ""}`}
      onClick={selectionMode ? () => onToggleSelect?.(message) : undefined}
    >
      {checkbox}
      <div className="message-row-content">
        {(() => {
          const isGroup = threadKey.startsWith("group:");
          const activeGroup = isGroup
            ? useSession.getState().groups.find((g) => g.id === threadKey.slice("group:".length))
            : undefined;
          const allowedMembers = isGroup
            ? activeGroup?.members ?? null
            : threadKey
              ? [threadKey]
              : null;
          const receiptState = resolveReceiptState(message, {
            mine,
            isGroup,
            topicId: message.topicId,
            myAccountId: currentAccountId,
            allowedMembers,
            otherMemberCount: isGroup
              ? Math.max(0, (activeGroup?.members.length ?? 0) - 1)
              : 1,
          });
          const showMeta =
            edited ||
            Boolean(message.pending) ||
            Boolean(message.sending) ||
            Boolean(message.waitingWallet) ||
            Boolean(message.sendFailed) ||
            receiptState !== "none";
          return showMeta ? (
          <div className="message-meta-line">
            {edited ? (
              <span className="message-edited-meta" data-testid="message-edited-label">
                Edited
              </span>
            ) : null}
            {message.pending ? (
              <span
                className="message-pending-clock"
                role="img"
                aria-label="Pending delivery"
                title="Queued — will be delivered when they join Gram"
              >
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
                  <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path
                    d="M8 4.5V8l2.4 1.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
            ) : null}
            {message.sending ? (
              <span className="message-sending" data-testid="message-sending" role="status">
                Sending…
              </span>
            ) : null}
            {message.waitingWallet ? (
              <span className="message-waiting-wallet" data-testid="message-waiting-wallet" role="status">
                <span>Waiting for wallet approval</span>
                <button
                  type="button"
                  className="message-open-wallet"
                  data-testid="message-open-wallet"
                  onClick={() => {
                    const accountId = useSession.getState().session?.accountId;
                    if (accountId) openHashPackApp(accountId);
                  }}
                >
                  Open HashPack
                </button>
              </span>
            ) : null}
            {receiptState === "delivered" ? (
              <span
                className="message-receipt message-receipt-delivered"
                data-testid="receipt-delivered"
                aria-label="Delivered"
                title="Delivered"
              >
                ✓
              </span>
            ) : receiptState === "seen" ? (
              <span
                className="message-receipt message-receipt-seen"
                data-testid="receipt-seen"
                aria-label="Seen"
                title="Seen"
              >
                ✓✓
              </span>
            ) : null}
            {message.sendFailed && message.id ? (
              <button
                type="button"
                className="message-send-failed"
                data-testid="message-send-failed"
                onClick={() => {
                  const accountId = useSession.getState().session?.accountId;
                  if (accountId && message.id) retryOutboxItem(runtime.chat, accountId, threadKey, message.id);
                }}
              >
                Not sent — tap to retry
              </button>
            ) : null}
            {message.pending && message.queueFailed ? (
              <span className="message-queue-failed" data-testid="pending-queue-failed">
                <span>couldn&apos;t queue, retry</span>
                <button
                  type="button"
                  className="message-queue-retry"
                  data-testid="pending-queue-retry"
                  onClick={() => {
                    void runtime.chat.retryPendingDmQueue?.(threadKey).then(() => onQueueRetried?.());
                  }}
                >
                  Retry
                </button>
              </span>
            ) : null}
          </div>
          ) : null;
        })()}
        <div className="message-row-body">
          {mine ? menuTrigger : null}
          <div
            className={`message-bubble-wrap${pressing ? " mcm-pressing" : ""}`}
            ref={bubbleRef}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={clearPress}
            onPointerCancel={clearPress}
            onPointerLeave={clearPress}
            onContextMenu={(event) => {
              if (selectionMode) return;
              event.preventDefault();
              clearPress();
              const native = event.nativeEvent as PointerEvent;
              openMenu(
                bubbleRef.current,
                "actions",
                longPressed.current || native.pointerType === "touch",
              );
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
          {mine ? null : menuTrigger}
        </div>
      </div>
      {menuOpen && !selectionMode ? (
        <MessageContextMenu
          message={message}
          anchor={
            !menuKind.mobile && wrapRef.current
              ? wrapRef.current
              : bubbleRef.current
          }
          mobile={menuKind.mobile}
          mode={menuKind.mode}
          mine={mine}
          returnFocus={triggerRef.current}
          onClose={() => setMenuOpen(false)}
          onReply={(msg) => setReplyQuote(threadKey, msg)}
          onCopy={(msg) => void copyMessageText(msg)}
          onReact={(msg, emoji) => toggleReaction(threadKey, msg, emoji)}
          onEdit={canEdit ? actions?.onEdit : undefined}
          onDelete={(msgs) => {
            if (actions?.onDelete) {
              actions.onDelete(msgs);
            } else {
              for (const msg of msgs) deleteMessage(threadKey, msg);
            }
          }}
          onSelectMultiple={actions?.onSelectMultiple}
          onInfo={actions?.onInfo}
        />
      ) : null}
      <ReplyQuoteBanner threadKey={threadKey} owner={message} />
    </div>
  );
}
