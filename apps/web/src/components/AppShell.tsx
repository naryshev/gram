import { Link, useLocation } from "react-router";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useSession } from "../state/session.js";
import { useShell, type ChatListFilter } from "../state/shell.js";
import { BetaBanner } from "./BetaBanner.js";
import { ConversationSidebar, totalUnreadCount } from "./ConversationSidebar.js";
import { ProfileCardHost } from "./ProfileCard.js";
import { ProfileFooter } from "./ProfileFooter.js";
import { useRuntime } from "./RuntimeProvider.js";
import { inspectorAvailable, ThreadInspector } from "./ThreadInspector.js";

const FILTERS: Array<{ id: ChatListFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "friends", label: "Friends" },
  { id: "groups", label: "Groups" },
];

function ChatsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8A2.5 2.5 0 0 1 17.5 16H9l-4.2 3.4A.8.8 0 0 1 3.5 18.8V5.5Z"
      />
    </svg>
  );
}

function ConnectIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M8.5 11a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Zm7 1a3 3 0 1 1 0-6 3 3 0 0 1 0 6ZM3.5 19.2c0-2.7 2.4-4.7 5-4.7s5 2 5 4.7V20H3.5v-.8Zm11.2.8v-.7c0-1.5-.6-2.8-1.6-3.8 1-.6 2.2-1 3.4-1 2.4 0 4.5 1.7 4.5 4.1V20h-6.3Z"
      />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M19.14 12.94c.04-.31.06-.63.06-.94s-.02-.63-.06-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54A.49.49 0 0 0 13.9 2h-3.8a.49.49 0 0 0-.49.42l-.36 2.54c-.59.24-1.13.55-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.48a.5.5 0 0 0 .12.64l2.03 1.58c-.04.31-.06.63-.06.94s.02.63.06.94L2.83 14.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.23.4.32.64.22l2.39-.96c.5.39 1.04.7 1.63.94l.36 2.54c.05.24.25.42.49.42h3.8c.24 0 .44-.18.49-.42l.36-2.54c.59-.24 1.13-.55 1.63-.94l2.39.96c.24.1.51 0 .64-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
      />
    </svg>
  );
}

function ComposeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8L4 17.2ZM19.7 7.3a1 1 0 0 0 0-1.4l-1.6-1.6a1 1 0 0 0-1.4 0l-1.2 1.2 2.8 2.8 1.4-1Z"
      />
    </svg>
  );
}

function isChatCanvas(pathname: string): boolean {
  return (
    /^\/chats\/[^/]+$/.test(pathname) ||
    /^\/groups\/[^/]+$/.test(pathname) ||
    /^\/servers\/[^/]+/.test(pathname)
  );
}

function isOpenMobileThread(pathname: string): boolean {
  return /^\/chats\/[^/]+$/.test(pathname) || /^\/groups\/[^/]+$/.test(pathname);
}

function isListHome(pathname: string): boolean {
  return pathname === "/" || pathname === "/chats" || pathname === "/groups";
}

export function AppShell({ children }: { children: ReactNode }) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const threadPrefs = useSession((state) => state.threadPrefs);
  const location = useLocation();
  const search = useShell((state) => state.search);
  const setSearch = useShell((state) => state.setSearch);
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  const setInspectorOpen = useShell((state) => state.setInspectorOpen);
  const setThreadQuery = useShell((state) => state.setThreadQuery);
  const listFilter = useShell((state) => state.listFilter);
  const setListFilter = useShell((state) => state.setListFilter);
  const canInspect = inspectorAvailable(location.pathname);
  const [mobile, setMobile] = useState(false);

  const chatsActive =
    location.pathname === "/" ||
    location.pathname.startsWith("/chats") ||
    location.pathname.startsWith("/groups");
  const connectActive =
    location.pathname === "/connect" || location.pathname.startsWith("/network");
  const settingsActive =
    location.pathname.startsWith("/settings") || location.pathname.startsWith("/devices");
  const connectTo = session ? "/network" : "/connect";
  const unreadTotal = session
    ? totalUnreadCount(
        session.accountId,
        location.pathname,
        runtime.chat
          .listGroups()
          .filter((group) => group.kind === "group")
          .map((group) => group.id),
        threads,
        threadPrefs,
      )
    : 0;
  const mobileDetail = mobile && !isListHome(location.pathname);
  const threadOpen = isOpenMobileThread(location.pathname);
  const showListFilters =
    !location.pathname.startsWith("/servers") && !location.pathname.startsWith("/i/");

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 767px)");
    const sync = () => setMobile(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    setThreadQuery("");
  }, [location.pathname, setThreadQuery]);

  useEffect(() => {
    if (!canInspect) setInspectorOpen(false);
  }, [canInspect, location.pathname, setInspectorOpen]);

  return (
    <div className="app-frame">
      <a className="skip-link visually-hidden" href="#main-stage">
        Skip to main content
      </a>
      <BetaBanner />
      <div
        className={`split-shell${canInspect && inspectorOpen ? " with-inspector" : ""}${
          mobileDetail ? " mobile-detail" : ""
        }${isChatCanvas(location.pathname) ? " chat-open" : ""}${
          threadOpen ? " thread-open" : ""
        }`}
      >
        <nav className="icon-rail" aria-label="App">
          <div className="icon-rail-top">
            <Link
              to="/chats"
              className={`rail-btn${chatsActive ? " active" : ""}`}
              aria-label="Chats"
              aria-current={chatsActive ? "page" : undefined}
            >
              <ChatsIcon />
              {unreadTotal > 0 ? (
                <span className="unread-badge rail-unread">{unreadTotal}</span>
              ) : null}
            </Link>
            <Link
              to={connectTo}
              className={`rail-btn${connectActive ? " active" : ""}`}
              aria-label="Connect"
              aria-current={connectActive ? "page" : undefined}
            >
              <ConnectIcon />
            </Link>
          </div>
          <div className="icon-rail-bottom">
            <Link
              to="/settings"
              className={`rail-btn${settingsActive ? " active" : ""}`}
              aria-label="Settings"
              aria-current={settingsActive ? "page" : undefined}
            >
              <SettingsIcon />
            </Link>
            <ProfileFooter />
          </div>
        </nav>
        <aside className="chat-list-pane">
          <div className="chat-list-header">
            <h1 className="chat-list-title">Chats</h1>
            <Link className="icon-btn" to={connectTo} aria-label="New chat">
              <ComposeIcon />
            </Link>
          </div>
          <label className="sidebar-search">
            <span className="sr-only">Search chats or 0.0.x</span>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Search chats or 0.0.x"
              placeholder="Search chats or 0.0.x"
            />
          </label>
          {showListFilters && !search.trim() ? (
            <div className="filter-pills" role="group" aria-label="Chat filters">
              {FILTERS.map((item) => (
                <button
                  key={item.id}
                  className="filter-pill"
                  type="button"
                  aria-pressed={listFilter === item.id}
                  onClick={() => setListFilter(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
          <ConversationSidebar />
        </aside>
        <main id="main-stage" tabIndex={-1} className="center-stage">
          {children}
        </main>
        {canInspect && inspectorOpen ? <ThreadInspector /> : null}
      </div>
      <ProfileCardHost />
      {mobile && !threadOpen ? (
        <nav className="mobile-dock" aria-label="App dock">
          <Link
            to="/chats"
            className={chatsActive ? "active" : undefined}
            aria-current={chatsActive ? "page" : undefined}
          >
            Chats
          </Link>
          <Link
            to={connectTo}
            className={connectActive ? "active" : undefined}
            aria-current={connectActive ? "page" : undefined}
          >
            Connect
          </Link>
          <Link
            to="/settings"
            className={settingsActive ? "active" : undefined}
            aria-current={settingsActive ? "page" : undefined}
          >
            Settings
          </Link>
        </nav>
      ) : null}
    </div>
  );
}
