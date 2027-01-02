import type { CSSProperties } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import type { ChatBubble } from "../lib/chat-service.js";
import { formatFullMessageTime, messageDate } from "../lib/message-time.js";
import { QUICK_REACTIONS, sentAtFromBubble } from "../lib/message-ux.js";
import { GramIcon, type GramIconName } from "./GramIcons.js";
import "./message-context-menu.css";

/** Existing message type (ChatBubble). */
export type Message = ChatBubble;

/**
 * Handlers owned by the message-actions work (edit, delete, multi-select, info/edit history).
 * Structurally compatible with Client's `MessageActionCallbacks`.
 */
export type MenuActionCallbacks = {
  onEdit?(msg: Message): void;
  onDelete?(msgs: Message[]): void;
  onSelectMultiple?(msg: Message): void;
  onInfo?(msg: Message): void;
};

export interface MessageContextMenuProps extends MenuActionCallbacks {
  message: Message;
  anchor: HTMLElement | null;
  mine: boolean;
  /** Element focus returns to when the menu closes. */
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onReply(msg: Message): void;
  onCopy(msg: Message): void;
  onReact(msg: Message, emoji: string): void;
  onForward?(msg: Message): void;
  onStar?(msg: Message): void;
  mobile?: boolean;
  mode?: "actions" | "reactions";
}

const EDGE = 8;
const GAP = 6;

function subscribePointer(callback: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia("(pointer: coarse)");
  query.addEventListener?.("change", callback);
  return () => query.removeEventListener?.("change", callback);
}

export function isCoarsePointer(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}

export function useCoarsePointer(): boolean {
  return useSyncExternalStore(subscribePointer, isCoarsePointer, () => false);
}

const PICKER_EMOJIS = [
  "😀",
  "😃",
  "😄",
  "😁",
  "😆",
  "😅",
  "🤣",
  "😂",
  "🙂",
  "🙃",
  "😉",
  "😊",
  "😇",
  "🥰",
  "😍",
  "🤩",
  "😘",
  "😗",
  "😚",
  "😋",
  "😛",
  "😜",
  "🤪",
  "😝",
  "🤗",
  "🤭",
  "🤫",
  "🤔",
  "🫡",
  "🤐",
  "🤨",
  "😐",
  "😑",
  "😶",
  "😏",
  "😒",
  "🙄",
  "😬",
  "🤥",
  "😌",
  "😔",
  "😪",
  "🤤",
  "😴",
  "😷",
  "🤒",
  "🤕",
  "🤢",
  "🤮",
  "🥵",
  "🥶",
  "🥴",
  "😵",
  "🤯",
  "🤠",
  "🥳",
  "🥸",
  "😎",
  "🤓",
  "🧐",
  "😕",
  "😟",
  "🙁",
  "😮",
  "😯",
  "😲",
  "😳",
  "🥺",
  "😦",
  "😧",
  "😨",
  "😰",
  "😥",
  "😢",
  "😭",
  "😱",
  "😖",
  "😣",
  "😞",
  "😓",
  "😩",
  "😫",
  "🥱",
  "😤",
  "😡",
  "😠",
  "🤬",
  "👍",
  "👎",
  "👏",
  "🙌",
  "🙏",
  "🤝",
  "💪",
  "🫶",
  "❤️",
  "🧡",
  "💛",
  "💚",
  "💙",
  "💜",
  "🖤",
  "🤍",
  "💔",
  "❣️",
  "💕",
  "💯",
  "🔥",
  "✨",
  "🎉",
  "🎊",
  "⭐",
  "🌟",
  "✅",
  "❌",
  "👀",
  "🤷",
  "🤦",
  "💀",
  "🙈",
];

export function MessageContextMenu(props: MessageContextMenuProps) {
  const {
    message,
    anchor,
    mine,
    returnFocus,
    onClose,
    onReply,
    onCopy,
    onReact,
    onForward,
    onStar,
    onEdit,
    onDelete,
    onSelectMultiple,
    onInfo,
    mobile = false,
    mode = "actions",
  } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const closedRef = useRef(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const headerId = useId();
  const reactionsOnly = mode === "reactions";

  const date = messageDate(message) ?? new Date(sentAtFromBubble(message));

  const measure = useCallback(() => {
    const root = rootRef.current;
    if (!root || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    const width = root.offsetWidth;
    const height = root.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let above = rect.top - GAP - height >= EDGE;
    let top = above ? rect.top - GAP - height : rect.bottom + GAP;
    if (!above && top + height > vh - EDGE) {
      // Neither side fits: use whichever side has more room, clamped to the viewport.
      if (rect.top > vh - rect.bottom) {
        above = true;
        top = EDGE;
      } else {
        top = vh - EDGE - height;
      }
    }
    let left = mine ? rect.right - width : rect.left;
    left = Math.max(EDGE, Math.min(left, vw - width - EDGE));
    top = Math.max(EDGE, Math.min(top, vh - height - EDGE));
    root.style.top = `${top}px`;
    root.style.left = `${left}px`;
    root.style.transformOrigin = `${mine ? "right" : "left"} ${above ? "bottom" : "top"}`;
    root.style.visibility = "visible";
  }, [anchor, mine]);

  useLayoutEffect(() => {
    measure();
  }, [measure, pickerOpen]);

  useLayoutEffect(() => {
    const first =
      rootRef.current?.querySelector<HTMLElement>(
        reactionsOnly ? "[data-reaction]" : '[role="menuitem"]',
      ) ?? rootRef.current?.querySelector<HTMLElement>("button");
    (first ?? rootRef.current)?.focus({ preventScroll: true });
  }, [reactionsOnly]);

  const restoreFocus = useCallback(() => {
    if (returnFocus && document.contains(returnFocus)) {
      returnFocus.focus({ preventScroll: true });
    }
  }, [returnFocus]);

  const close = useCallback(
    (restore: boolean) => {
      if (closedRef.current) return;
      closedRef.current = true;
      onClose();
      if (restore) restoreFocus();
    },
    [onClose, restoreFocus],
  );

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || rootRef.current?.contains(target)) return;
      // The trigger toggles the menu itself on click.
      if (returnFocus?.classList.contains("message-actions") && returnFocus.contains(target))
        return;
      close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (pickerOpen) {
          setPickerOpen(false);
          rootRef.current?.querySelector<HTMLElement>(".cmp-more-emoji")?.focus();
          return;
        }
        close(true);
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      if (anchor && !document.contains(anchor)) {
        close(false);
        return;
      }
      measure();
    };
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, close, measure, pickerOpen, returnFocus]);

  useEffect(() => {
    if (pickerOpen) {
      rootRef.current
        ?.querySelector<HTMLElement>(".cmp-picker-grid button")
        ?.focus({ preventScroll: true });
    }
  }, [pickerOpen]);

  const run = (action: () => void) => {
    if (closedRef.current) return;
    close(true);
    action();
  };

  const actions: Array<{
    id: string;
    label: string;
    icon: GramIconName;
    handler?: (msg: Message) => void;
    danger?: boolean;
  }> = [
    { id: "forward", label: "Forward", icon: "forward", handler: onForward },
    { id: "copy", label: "Copy", icon: "copy", handler: onCopy },
    ...(mobile ? [{ id: "reply", label: "Reply", icon: "reply" as const, handler: onReply }] : []),
    { id: "edit", label: "Edit", icon: "edit", handler: mine ? onEdit : undefined },
    { id: "select", label: "Select", icon: "select", handler: onSelectMultiple },
    { id: "info", label: "Info", icon: "info", handler: onInfo },
    { id: "star", label: "Star", icon: "star", handler: onStar },
    {
      id: "delete",
      label: mine ? "Unsend" : "Delete",
      icon: "delete",
      handler: onDelete ? (msg) => onDelete([msg]) : undefined,
      danger: true,
    },
  ];

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const inMenu = !!active?.closest('[role="menu"]');
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    let selector: string;
    if (pickerOpen) selector = ".cmp-picker-grid button";
    else if (reactionsOnly) selector = "[data-reaction]";
    else if (horizontal && !inMenu) selector = "[data-reaction]";
    else selector = '[role="menuitem"]';
    const items = [...(rootRef.current?.querySelectorAll<HTMLElement>(selector) ?? [])].filter(
      (item) => !item.hasAttribute("disabled"),
    );
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.findIndex((item) => item === active);
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      next = index < 0 ? 0 : (index + 1) % items.length;
    } else {
      next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
    }
    items[next]?.focus({ preventScroll: false });
  };

  const react = (emoji: string) => run(() => onReact(message, emoji));

  return createPortal(
    <div
      ref={rootRef}
      className={`cmp-root${mobile ? " cmp-mobile" : ""}${reactionsOnly ? " cmp-reactions-only" : ""}`}
      role={reactionsOnly || mobile ? "dialog" : undefined}
      aria-label={reactionsOnly ? "Add reaction" : mobile ? "Message actions" : undefined}
      tabIndex={-1}
      style={{ visibility: "hidden" } as CSSProperties}
      onKeyDown={onMenuKey}
      onContextMenu={(event) => event.preventDefault()}
    >
      {pickerOpen ? (
        <div className="cmp-picker" role="dialog" aria-label="Emoji picker">
          <div className="cmp-picker-head">
            <span>Pick a reaction</span>
            <button
              type="button"
              aria-label="Close emoji picker"
              onClick={() => setPickerOpen(false)}
            >
              ×
            </button>
          </div>
          <div className="cmp-picker-grid">
            {PICKER_EMOJIS.map((emoji, index) => (
              <button
                key={`${emoji}-${index}`}
                type="button"
                aria-label={`React with ${emoji}`}
                onClick={() => react(emoji)}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <>
          {mobile || reactionsOnly ? (
            <div className="cmp-reactions" role="group" aria-label="Quick reactions">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  data-reaction=""
                  aria-label={`React with ${emoji}`}
                  onClick={() => react(emoji)}
                >
                  {emoji}
                </button>
              ))}
              <button
                type="button"
                className="cmp-more-emoji"
                data-reaction=""
                aria-label="More emoji"
                aria-expanded={pickerOpen}
                onClick={() => setPickerOpen(true)}
              >
                +
              </button>
            </div>
          ) : null}
          {!reactionsOnly ? (
            <div
              className="cmp-content"
              role="menu"
              aria-label="Message actions"
              aria-describedby={headerId}
            >
              <div className="cmp-header" id={headerId}>
                <time dateTime={date.toISOString()}>{formatFullMessageTime(date)}</time>
              </div>
              <div className="cmp-list">
                {actions.map((action) => {
                  const handler = action.handler;
                  if (!handler) return null;
                  return (
                    <button
                      key={action.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      className={`cmp-item${action.danger ? " cmp-danger" : ""}`}
                      data-action={action.id}
                      onClick={() => run(() => handler(message))}
                    >
                      <span>{action.label}</span>
                      <GramIcon name={action.icon} size={18} />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>,
    document.body,
  );
}

export function showCopiedToast(text = "Copied"): void {
  const existing = document.querySelector(".mcm-toast");
  existing?.remove();
  const toast = document.createElement("div");
  toast.className = "mcm-toast";
  toast.setAttribute("role", "status");
  toast.textContent = text;
  document.body.appendChild(toast);
  window.setTimeout(() => toast.classList.add("mcm-toast-out"), 1200);
  window.setTimeout(() => toast.remove(), 1500);
}

export async function copyMessageText(message: Message): Promise<void> {
  const text = message.text ?? (message.amount ? `${message.amount} HBAR` : "");
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    // Clipboard can be unavailable (permissions, insecure context).
  }
  showCopiedToast("Copied");
}
