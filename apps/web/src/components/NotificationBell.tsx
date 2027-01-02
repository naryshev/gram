import { blockedAccountsFor, useBlocks } from "../lib/blocks-store.js";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { formatHandle } from "../lib/handles.js";
import {
  buildNotifications,
  markNotificationsRead,
  readNotificationReads,
  subscribeNotificationReads,
  unreadNotificationCount,
  type NotificationItem,
  type NotificationKind,
} from "../lib/notification-feed.js";
import { useSession } from "../state/session.js";
import { GramIcon } from "./GramIcons.js";
import "./notification-bell.css";

function useNotificationItems(): { accountId: string | null; items: NotificationItem[] } {
  const session = useSession((state) => state.session);
  const friendRequests = useSession((state) => state.friendRequests);
  const communities = useSession((state) => state.communities);
  const groups = useSession((state) => state.groups);
  const threads = useSession((state) => state.threads);
  const profiles = useSession((state) => state.profiles);
  const accountId = session?.accountId ?? null;
  const blocks = useBlocks();
  const readsVersion = useSyncExternalStore(
    subscribeNotificationReads,
    () => (accountId ? JSON.stringify([...readNotificationReads(accountId)]) : ""),
    () => "",
  );
  const items = useMemo(() => {
    if (!accountId) return [];
    const blocked = blockedAccountsFor(accountId);
    const visibleRequests =
      blocked.size === 0
        ? friendRequests
        : { ...friendRequests, incoming: friendRequests.incoming.filter((req) => !blocked.has(req.fromAccount)) };
    const visibleThreads =
      blocked.size === 0
        ? threads
        : Object.fromEntries(
            Object.entries(threads)
              .filter(([key]) => key.startsWith("group:") || !blocked.has(key))
              .map(([key, rows]) => [key, key.startsWith("group:") ? rows.filter((row) => !blocked.has(row.from)) : rows]),
          );
    return buildNotifications(
      {
        selfId: accountId,
        friendRequests: visibleRequests,
        communities,
        groups,
        threads: visibleThreads,
        profiles,
        readIds: readNotificationReads(accountId),
      },
      formatHandle,
    );
    // readsVersion re-reads localStorage after mark-read.
  }, [accountId, blocks, friendRequests, communities, groups, threads, profiles, readsVersion]);
  return { accountId, items };
}

const KIND_ICON: Record<NotificationKind, "invite" | "account" | "chats"> = {
  request: "invite",
  approval: "account",
  payment: "chats",
};

function stamp(at: number): string {
  if (!at) return "";
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function NotificationList({
  items,
  onOpen,
  onMarkAll,
}: {
  items: NotificationItem[];
  onOpen: (item: NotificationItem) => void;
  onMarkAll: () => void;
}) {
  const unread = unreadNotificationCount(items);
  return (
    <>
      <div className="notif-head">
        <h2 className="notif-title">Notifications</h2>
        <button type="button" className="notif-mark-all" onClick={onMarkAll} disabled={unread === 0}>
          Mark all read
        </button>
      </div>
      {items.length === 0 ? (
        <p className="notif-empty">No notifications yet.</p>
      ) : (
        <ul className="notif-list" aria-label="Notifications list">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={"notif-item" + (item.read ? "" : " is-unread")}
                onClick={() => onOpen(item)}
              >
                <span className={"notif-icon notif-kind-" + item.kind} aria-hidden="true">
                  <GramIcon name={KIND_ICON[item.kind]} size={18} />
                </span>
                <span className="notif-copy">
                  <span className="notif-item-top">
                    <span className="notif-item-title">{item.title}</span>
                    {item.at ? <time className="notif-stamp">{stamp(item.at)}</time> : null}
                  </span>
                  <span className="notif-detail">{item.detail}</span>
                </span>
                {item.read ? null : <span className="notif-dot" aria-label="Unread" role="img" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Bell with unread badge. Desktop: popover under the Chats header. Mobile: bottom sheet. */
export function NotificationBell({ placement }: { placement: "desktop" | "mobile" }) {
  const { accountId, items } = useNotificationItems();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [anchor, setAnchor] = useState({ top: 0, left: 0 });
  useLayoutEffect(() => {
    if (!open || placement !== "desktop") return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(340, window.innerWidth * 0.8);
    setAnchor({ top: rect.bottom + 8, left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) });
  }, [open, placement]);
  const unread = unreadNotificationCount(items);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (wrapRef.current?.contains(target)) return;
      if ((target as Element).closest?.(".notif-panel")) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  if (!accountId) return null;

  function openItem(item: NotificationItem) {
    markNotificationsRead(accountId!, [item.id]);
    setOpen(false);
    navigate(item.to);
  }

  const list = (
    <NotificationList
      items={items}
      onOpen={openItem}
      onMarkAll={() => markNotificationsRead(accountId, items.map((item) => item.id))}
    />
  );

  return (
    <div className={"notif-bell-wrap notif-" + placement} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={"icon-btn notif-bell" + (placement === "mobile" ? " notif-bell-mobile" : "")}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="Notifications"
        onClick={() => setOpen((prev) => !prev)}
      >
        <GramIcon name="bell" size={18} />
        {unread > 0 ? (
          <span className="notif-badge" aria-hidden="true" data-testid="notification-badge">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </button>
      {open && placement === "desktop"
        ? createPortal(
            <div
              id={panelId}
              className="notif-panel notif-popover"
              role="dialog"
              aria-label="Notifications"
              style={{ top: anchor.top, left: anchor.left }}
            >
              {list}
            </div>,
            document.body,
          )
        : null}
      {open && placement === "mobile"
        ? createPortal(
            <div className="notif-sheet-layer" onClick={() => setOpen(false)}>
              <div
                id={panelId}
                className="notif-panel notif-sheet"
                role="dialog"
                aria-modal="true"
                aria-label="Notifications"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="notif-grabber" aria-hidden="true" />
                {list}
                <button type="button" className="notif-done" onClick={() => setOpen(false)}>
                  Done
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
