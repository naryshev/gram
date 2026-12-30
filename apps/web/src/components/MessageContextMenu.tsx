import type { CSSProperties } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { ChatBubble } from "../lib/chat-service.js";
import { QUICK_REACTIONS } from "../lib/message-ux.js";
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
  /** The live bubble element the menu lifts (a clone is rendered above the overlay). */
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
  /** Extra content revealed by "More…", e.g. the message timestamp. */
  moreDetails?: ReactNode;
}

const EXIT_MS = 180;
const GAP = 10;
const EDGE = 12;
const BAR_H = 56;
const PICKER_EMOJIS = [
  "😀", "😃", "😄", "😁", "😆", "😅", "🤣", "😂", "🙂", "🙃", "😉", "😊",
  "😇", "🥰", "😍", "🤩", "😘", "😗", "😚", "😋", "😛", "😜", "🤪", "😝",
  "🤗", "🤭", "🤫", "🤔", "🫡", "🤐", "🤨", "😐", "😑", "😶", "😏", "😒",
  "🙄", "😬", "🤥", "😌", "😔", "😪", "🤤", "😴", "😷", "🤒", "🤕", "🤢",
  "🤮", "🥵", "🥶", "🥴", "😵", "🤯", "🤠", "🥳", "🥸", "😎", "🤓", "🧐",
  "😕", "😟", "🙁", "😮", "😯", "😲", "😳", "🥺", "😦", "😧", "😨", "😰",
  "😥", "😢", "😭", "😱", "😖", "😣", "😞", "😓", "😩", "😫", "🥱", "😤",
  "😡", "😠", "🤬", "👍", "👎", "👏", "🙌", "🙏", "🤝", "💪", "🫶", "❤️",
  "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "💔", "❣️", "💕", "💯", "🔥",
  "✨", "🎉", "🎊", "⭐", "🌟", "✅", "❌", "👀", "🤷", "🤦", "💀", "🙈",
];

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

interface Layout {
  barTop: number;
  bubbleTop: number;
  bubbleLeft: number;
  bubbleWidth: number;
  bubbleHeight: number;
  bubbleMaxHeight: number;
  menuTop: number;
  menuLeft: number;
  menuWidth: number;
  originX: number;
}

function computeLayout(
  anchor: DOMRect,
  bubbleSize: { width: number; height: number },
  menuSize: { width: number; height: number },
  mine: boolean,
): Layout {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const safeTop = EDGE;
  const safeBottom = EDGE;
  const menuWidth = Math.min(menuSize.width || 260, vw - EDGE * 2);
  const menuHeight = menuSize.height || 380;
  const available = vh - safeTop - safeBottom;
  const fixed = BAR_H + GAP + GAP + menuHeight;
  const bubbleMaxHeight = Math.max(44, Math.min(bubbleSize.height, available - fixed));
  const bubbleHeight = Math.min(bubbleSize.height, bubbleMaxHeight);
  const stack = BAR_H + GAP + bubbleHeight + GAP + menuHeight;
  let barTop = anchor.top - GAP - BAR_H;
  const overflowBottom = barTop + stack - (vh - safeBottom);
  if (overflowBottom > 0) barTop -= overflowBottom;
  if (barTop < safeTop) barTop = safeTop;
  const bubbleTop = barTop + BAR_H + GAP;
  const bubbleWidth = Math.min(bubbleSize.width, vw - EDGE * 2);
  let bubbleLeft = mine ? anchor.right - bubbleWidth : anchor.left;
  bubbleLeft = Math.min(Math.max(bubbleLeft, EDGE), vw - EDGE - bubbleWidth);
  let menuLeft = mine ? bubbleLeft + bubbleWidth - menuWidth : bubbleLeft;
  menuLeft = Math.min(Math.max(menuLeft, EDGE), vw - EDGE - menuWidth);
  return {
    barTop,
    bubbleTop,
    bubbleLeft,
    bubbleWidth,
    bubbleHeight,
    bubbleMaxHeight,
    menuTop: bubbleTop + bubbleHeight + GAP,
    menuLeft,
    menuWidth,
    originX: mine ? bubbleLeft + bubbleWidth : bubbleLeft,
  };
}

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
    moreDetails,
  } = props;
  const [phase, setPhase] = useState<"enter" | "open" | "closing">("enter");
  const [layout, setLayout] = useState<Layout | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [cloneHtml, setCloneHtml] = useState("");
  const [cloneClass, setCloneClass] = useState("bubble");
  const dialogRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);
  const reduced = prefersReducedMotion();

  useLayoutEffect(() => {
    if (!anchor) return;
    const clone = anchor.cloneNode(true) as HTMLElement;
    clone.removeAttribute("id");
    clone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
    setCloneHtml(clone.innerHTML);
    setCloneClass(anchor.className || "bubble");
  }, [anchor]);

  const measure = useCallback(() => {
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const menu = menuRef.current;
    setLayout(
      computeLayout(
        rect,
        { width: rect.width, height: rect.height },
        {
          width: menu?.offsetWidth || 260,
          height: menu?.offsetHeight || 380,
        },
        mine,
      ),
    );
  }, [anchor, mine, moreOpen, pickerOpen]);

  useLayoutEffect(() => {
    measure();
  }, [measure, cloneHtml]);

  useEffect(() => {
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [measure]);

  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => setPhase((p) => (p === "enter" ? "open" : p)));
    });
    return () => window.cancelAnimationFrame(id);
  }, []);

  const finishClose = useCallback(() => {
    onClose();
    const target = returnFocus;
    window.setTimeout(() => {
      if (target && document.contains(target)) target.focus({ preventScroll: true });
    }, 0);
  }, [onClose, returnFocus]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (reduced) {
      finishClose();
      return;
    }
    setPhase("closing");
    window.setTimeout(finishClose, EXIT_MS);
  }, [finishClose, reduced]);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const first = dialogRef.current?.querySelector<HTMLElement>("[data-reaction]");
    first?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (pickerOpen) {
          setPickerOpen(false);
          return;
        }
        requestClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pickerOpen, requestClose]);

  const run = (action: () => void) => {
    action();
    requestClose();
  };

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...(dialogRef.current?.querySelectorAll<HTMLElement>(
        '[data-reaction]:not([disabled]), [role="menuitem"]:not([disabled])',
      ) ?? []),
    ];
    if (items.length === 0) return;
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    } else if (event.key === "Tab") {
      // Keep focus inside the dialog.
      event.preventDefault();
      const dir = event.shiftKey ? -1 : 1;
      items[(index + dir + items.length) % items.length]?.focus();
    }
  };

  const actions: Array<{
    id: string;
    label: string;
    icon: GramIconName;
    handler?: (msg: Message) => void;
    danger?: boolean;
    hidden?: boolean;
    separatorBefore?: boolean;
  }> = [
    { id: "reply", label: "Reply", icon: "reply", handler: onReply },
    { id: "forward", label: "Forward", icon: "forward", handler: onForward },
    { id: "select", label: "Select multiple", icon: "select", handler: onSelectMultiple },
    { id: "copy", label: "Copy", icon: "copy", handler: onCopy },
    { id: "edit", label: "Edit", icon: "edit", handler: onEdit, hidden: !mine },
    { id: "info", label: "Info", icon: "info", handler: onInfo },
    { id: "star", label: "Star", icon: "star", handler: onStar },
    {
      id: "delete",
      label: "Delete",
      icon: "delete",
      handler: onDelete ? (msg) => onDelete([msg]) : undefined,
      danger: true,
    },
  ];

  const react = (emoji: string) => run(() => onReact(message, emoji));

  const style = layout
    ? ({
        "--mcm-bar-top": `${layout.barTop}px`,
        "--mcm-bubble-top": `${layout.bubbleTop}px`,
        "--mcm-bubble-left": `${layout.bubbleLeft}px`,
        "--mcm-bubble-width": `${layout.bubbleWidth}px`,
        "--mcm-bubble-max-height": `${layout.bubbleMaxHeight}px`,
        "--mcm-menu-top": `${layout.menuTop}px`,
        "--mcm-menu-left": `${layout.menuLeft}px`,
        "--mcm-menu-width": `${layout.menuWidth}px`,
      } as CSSProperties)
    : undefined;

  return createPortal(
    <div
      ref={dialogRef}
      className={`mcm-root mcm-${phase}${pickerOpen ? " mcm-picker-open" : ""}${mine ? " mcm-mine" : ""}${reduced ? " mcm-reduced" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Message actions"
      style={style}
      onKeyDown={onMenuKey}
    >
      <div className="mcm-backdrop" data-testid="mcm-backdrop" onClick={requestClose} />
      <div
        ref={barRef}
        className="mcm-reactions"
        role="group"
        aria-label="Quick reactions"
        style={pickerOpen ? { visibility: "hidden" } : undefined}
      >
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
          className="mcm-more-emoji"
          aria-label="More emoji"
          aria-expanded={pickerOpen}
          onClick={() => setPickerOpen(true)}
        >
          +
        </button>
      </div>
      {pickerOpen ? (
        <div className="mcm-picker" role="dialog" aria-label="Emoji picker">
          <div className="mcm-picker-head">
            <span>Pick a reaction</span>
            <button type="button" aria-label="Close emoji picker" onClick={() => setPickerOpen(false)}>
              ×
            </button>
          </div>
          <div className="mcm-picker-grid">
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
      ) : null}
      <div
        className={`mcm-bubble-clone ${cloneClass}`}
        aria-hidden="true"
        style={{ maxHeight: layout ? layout.bubbleMaxHeight : undefined }}
        dangerouslySetInnerHTML={{ __html: cloneHtml }}
      />
      <div
        ref={menuRef}
        className="mcm-menu"
        role="menu"
        aria-label="Message actions list"
      >
        {actions
          .filter((action) => !action.hidden)
          .map((action) => {
            const handler = action.handler;
            return (
              <button
                key={action.id}
                type="button"
                role="menuitem"
                className={`mcm-item${action.danger ? " mcm-danger" : ""}`}
                disabled={!handler}
                aria-disabled={!handler || undefined}
                data-action={action.id}
                onClick={() => {
                  if (!handler) return;
                  run(() => handler(message));
                }}
              >
                <span className="mcm-item-label">{action.label}</span>
                <span className="mcm-item-icon" aria-hidden="true">
                  <GramIcon name={action.icon} size={20} />
                </span>
              </button>
            );
          })}
        <div className="mcm-separator" role="separator" />
        <button
          type="button"
          role="menuitem"
          className="mcm-item"
          data-action="more"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((open) => !open)}
        >
          <span className="mcm-item-label">More…</span>
          <span className="mcm-item-icon" aria-hidden="true">
            <GramIcon name="more" size={20} />
          </span>
        </button>
        {moreOpen ? (
          <div className="mcm-more-details" role="note">
            {moreDetails ?? "No more actions yet"}
          </div>
        ) : null}
      </div>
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
