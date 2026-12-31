import { Link, useLocation, useNavigate } from "react-router";
import { forwardRef, type ReactNode, type RefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { useMobileThreadTransition } from "../hooks/useMobileThreadTransition.js";
import { usePullToRefresh } from "../hooks/usePullToRefresh.js";
import { useGramSettings } from "../hooks/useGramSettings.js";
import { MobileThreadContext } from "./MobileThreadContext.js";
import { assertMainnetSession } from "../adapters/chain-wallet.js";
import { formatHandle } from "../lib/handles.js";
import { resolveWalletProfile, viewProfile } from "../lib/profile.js";
import { ConnectPage } from "../pages/ConnectPage.js";
import { SettingsPage } from "../pages/SettingsPage.js";
import { NetworkPage } from "../pages/NetworkPage.js";
import { groupThreadKey, useSession } from "../state/session.js";
import { isSplashReleased } from "../state/splash-release.js";
import { useShell } from "../state/shell.js";
import { ConversationSidebar, totalUnreadCount } from "./ConversationSidebar.js";
import { SearchPill } from "./SearchPill.js";
import { NewChatSheet } from "./NewChatSheet.js";
import { NotificationBell } from "./NotificationBell.js";
import { NewCommunityFlow } from "./NewCommunityFlow.js";
import { resolveSearchQuery } from "../lib/smart-search.js";
import { AccountSwitcherList } from "./AccountSwitcherList.js";
import { ProfileCardHost } from "./ProfileCard.js";
import { ChatFilterPills } from "./ChatFilterPills.js";
import { useRuntime } from "./RuntimeProvider.js";
import { DEVICE_LINK_REFRESH_NOTICE } from "../lib/chat-service.js";
import { DeviceLinkRetryBanner } from "./DeviceLinkRetryBanner.js";
import { inspectorAvailable, ThreadInspector } from "./ThreadInspector.js";

type MobilePane = "connect" | "chats" | "you";

const MOBILE_PANES: MobilePane[] = ["connect", "chats", "you"];

interface SnapEvent extends Event {
  readonly snapTargetInline?: Element | null;
}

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

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        d="M12 5v14M5 12h14"
      />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <circle cx="5" cy="12" r="2.1" fill="currentColor" />
      <circle cx="12" cy="12" r="2.1" fill="currentColor" />
      <circle cx="19" cy="12" r="2.1" fill="currentColor" />
    </svg>
  );
}

function ContactsTabIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
      <circle cx="9" cy="8.5" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.9" />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        d="M3.5 19c0-2.9 2.5-5 5.5-5s5.5 2.1 5.5 5M15.5 5.6a3.1 3.1 0 0 1 0 5.8M17.2 14.4c2 .6 3.3 2.3 3.3 4.6"
      />
    </svg>
  );
}

/** Mobile top-left ••• menu: holds Refresh and the signed-in/signed-out status. */
function MobileMoreMenu({
  refreshing,
  onRefresh,
}: {
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="mobile-more-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn mobile-more-btn"
        aria-label="More options"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        <MoreIcon />
      </button>
      {open ? (
        <div id={menuId} className="mobile-more-menu" role="dialog" aria-label="More options">
          <div className="mobile-more-status">
            <HeaderAuthStatus />
          </div>
          <AccountSwitcherList onClose={() => setOpen(false)} />
          <button
            type="button"
            className={`mobile-more-item refresh-btn${refreshing ? " is-refreshing" : ""}`}
            aria-label="Refresh chats"
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={onRefresh}
          >
            <span className="refresh-btn-icon">
              <RefreshIcon />
            </span>
            <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Desktop account menu: the account chip opens the multi-account switcher. */
function DesktopAccountMenu() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef(false);
  const menuId = useId();
  const sessionId = useSession((state) => state.session?.accountId ?? null);

  useEffect(() => {
    setOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    if (focusOnOpen.current) {
      menuRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href]")?.focus();
      focusOnOpen.current = false;
    }
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div
      className="mobile-more-wrap desktop-account-menu"
      ref={wrapRef}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) {
          setOpen(false);
        }
      }}
    >
      <HeaderAuthStatus
        trigger={{
          ref: triggerRef,
          open,
          menuId,
          onToggle: (keyboard) => {
            focusOnOpen.current = keyboard;
            setOpen((prev) => !prev);
          },
          onOpen: () => {
            focusOnOpen.current = true;
            if (open) {
              menuRef.current
                ?.querySelector<HTMLElement>("button:not(:disabled), a[href]")
                ?.focus();
            } else setOpen(true);
          },
        }}
      />
      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          className="mobile-more-menu"
          role="dialog"
          aria-label="Accounts"
          onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]"),
            );
            if (!items.length) return;
            event.preventDefault();
            const index = items.indexOf(document.activeElement as HTMLElement);
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : event.key === "ArrowDown"
                    ? (index + 1) % items.length
                    : (index - 1 + items.length) % items.length;
            items[next]?.focus();
          }}
        >
          <AccountSwitcherList onClose={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}

function RefreshIcon() {
  return (
    <svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M20 12a8 8 0 1 1-2.34-5.66M20 4v4.5h-4.5"
      />
    </svg>
  );
}

export const REFRESH_TIMEOUT_MS = 10_000;
export const MANUAL_REFRESH_EVENT = "gram:manual-refresh";

let refreshTimeoutOverrideMs: number | null = null;

/** Test hook so timeout regressions do not wait the full 10s. */
export function setRefreshTimeoutMsForTests(ms: number | null): void {
  refreshTimeoutOverrideMs = ms;
}

function currentRefreshTimeoutMs(): number {
  return refreshTimeoutOverrideMs ?? REFRESH_TIMEOUT_MS;
}

function RefreshButton({
  refreshing,
  onRefresh,
}: {
  refreshing: boolean;
  onRefresh: () => void;
}) {
  return (
    <button
      type="button"
      className={`icon-btn refresh-btn${refreshing ? " is-refreshing" : ""}`}
      aria-label="Refresh chats"
      aria-busy={refreshing}
      disabled={refreshing}
      title="Refresh chats"
      onClick={onRefresh}
    >
      <span className="refresh-btn-icon">
        <RefreshIcon />
      </span>
    </button>
  );
}

interface AccountTrigger {
  ref: RefObject<HTMLButtonElement | null>;
  open: boolean;
  menuId: string;
  onToggle: (keyboard: boolean) => void;
  onOpen: () => void;
}

function HeaderAuthStatus({ trigger }: { trigger?: AccountTrigger }) {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  const [imageFailed, setImageFailed] = useState(false);
  const view = session ? viewProfile(session.accountId, profile.data ?? null) : null;
  const avatarUrl = view?.avatarUrl ?? null;

  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);

  if (!session || !view) {
    return (
      <Link
        to="/connect"
        className="auth-status auth-status-out"
        data-testid="header-auth-status"
        data-auth="signed-out"
        aria-label="Signed out. Connect wallet"
      >
        <span className="auth-status-dot" aria-hidden="true" />
        <span className="auth-status-label">Signed out</span>
        <span className="auth-status-label-short" aria-hidden="true">
          Connect
        </span>
      </Link>
    );
  }

  const handle = formatHandle(view.displayName);
  const showImage = Boolean(avatarUrl) && !imageFailed;
  const content = (
    <>
      <span className="auth-status-avatar" aria-hidden="true">
        {showImage ? (
          <img src={avatarUrl ?? undefined} alt="" onError={() => setImageFailed(true)} />
        ) : (
          handle.slice(0, 1).toUpperCase()
        )}
        <span className="auth-status-dot" />
      </span>
      <span className="auth-status-label" aria-hidden="true">
        {handle}
      </span>
    </>
  );

  if (trigger) {
    return (
      <button
        ref={trigger.ref}
        type="button"
        className="auth-status auth-status-in auth-status-trigger"
        data-testid="header-auth-status"
        data-auth="signed-in"
        aria-label={`Signed in as ${handle} (${session.accountId}). Accounts menu`}
        title={`Signed in as ${handle} · ${session.accountId}`}
        aria-haspopup="dialog"
        aria-expanded={trigger.open}
        aria-controls={trigger.open ? trigger.menuId : undefined}
        onClick={(event) => trigger.onToggle(event.detail === 0)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            trigger.onOpen();
          }
        }}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      className="auth-status auth-status-in"
      data-testid="header-auth-status"
      data-auth="signed-in"
      role="status"
      aria-label={`Signed in as ${handle} (${session.accountId})`}
      title={`Signed in as ${handle} · ${session.accountId}`}
    >
      {content}
    </span>
  );
}

function SignedOutChatsEmpty() {
  return (
    <div className="sidebar-scroll">
      <div className="signed-out-empty chats-card" data-testid="signed-out-chats">
        <span className="signed-out-empty-badge">
          <span className="auth-status-dot" aria-hidden="true" />
          Signed out
        </span>
        <h2 className="signed-out-empty-title">You&apos;re signed out</h2>
        <p className="note">
          Connect your Hedera wallet to see your chats, groups, and friend requests.
        </p>
        <Link className="btn signed-out-empty-cta" to="/connect">
          Connect wallet
        </Link>
      </div>
    </div>
  );
}

function isChatCanvas(pathname: string): boolean {
  return (
    /^\/chats\/[^/]+$/.test(pathname) ||
    /^\/chats\/request\/[^/]+$/.test(pathname) ||
    /^\/groups\/[^/]+$/.test(pathname) ||
    /^\/servers\/[^/]+/.test(pathname)
  );
}

function isOpenMobileThread(pathname: string): boolean {
  return (
    /^\/chats\/[^/]+$/.test(pathname) ||
    /^\/chats\/request\/[^/]+$/.test(pathname) ||
    /^\/groups\/[^/]+$/.test(pathname)
  );
}

function isListHome(pathname: string): boolean {
  return pathname === "/" || pathname === "/chats" || pathname === "/groups";
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function paneFromTarget(target: Element | null | undefined): MobilePane | null {
  const pane = target?.getAttribute("data-pane");
  return pane === "chats" || pane === "connect" || pane === "you" ? pane : null;
}

const MobileTabBar = forwardRef<
  HTMLElement,
  {
    activePane: MobilePane;
    pendingPane: MobilePane | null;
    hrefFor: (pane: MobilePane) => string;
    unreadTotal: number;
    initialProgress: number;
    underThread?: boolean;
  }
>(function MobileTabBar(
  { activePane, pendingPane, hrefFor, unreadTotal, initialProgress, underThread = false },
  ref,
) {
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(session?.accountId);
  const [imageFailed, setImageFailed] = useState(false);
  const view = session ? viewProfile(session.accountId, profile.data ?? null) : null;
  const avatarUrl = view?.avatarUrl ?? null;
  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);
  const showImage = Boolean(avatarUrl) && !imageFailed;
  const initial = view ? formatHandle(view.displayName).slice(0, 1).toUpperCase() : "?";
  const tabs: Array<{ pane: MobilePane; label: string }> = [
    { pane: "connect", label: "Contacts" },
    { pane: "chats", label: "Chats" },
    { pane: "you", label: "You" },
  ];
  return (
    <nav
      ref={ref}
      className={`mobile-tabbar${underThread ? " mobile-tabbar-under-thread" : ""}`}
      aria-label="Mobile navigation"
      aria-hidden={underThread || undefined}
      inert={underThread || undefined}
      data-testid="mobile-tabbar"
      style={{ "--tab-progress": initialProgress } as import("react").CSSProperties}
    >
      <span className="mobile-tabbar-indicator" aria-hidden="true" data-testid="mobile-tabbar-indicator" />
      {tabs.map(({ pane, label }) => {
        const active = activePane === pane;
        return (
          <Link
            key={pane}
            to={hrefFor(pane)}
            className={`mobile-tabbar-tab${active ? " active" : ""}${
              pendingPane === pane && !active ? " pending" : ""
            }`}
            aria-current={active ? "page" : undefined}
            data-pane={pane}
          >
            <span className="mobile-tabbar-icon" aria-hidden="true">
              {pane === "connect" ? (
                <ContactsTabIcon />
              ) : pane === "chats" ? (
                <ChatsIcon />
              ) : showImage ? (
                <img
                  className="mobile-tabbar-avatar"
                  src={avatarUrl ?? undefined}
                  alt=""
                  onError={() => setImageFailed(true)}
                />
              ) : (
                <span className="mobile-tabbar-avatar">{initial}</span>
              )}
              {pane === "chats" && unreadTotal > 0 ? (
                <span className="unread-badge mobile-tabbar-unread">{unreadTotal}</span>
              ) : null}
            </span>
            <span className="mobile-tabbar-label">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
});

export function AppShell({ children }: { children: ReactNode }) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const threadPrefs = useSession((state) => state.threadPrefs);
  const incomingRequestCount = useSession((state) => state.friendRequests.incoming.length);
  const location = useLocation();
  const navigate = useNavigate();
  const search = useShell((state) => state.search);
  const searchAutoPrefix = useShell((state) => state.searchAutoPrefix);
  const setSearchState = useShell((state) => state.setSearchState);
  const inspectorOpen = useShell((state) => state.inspectorOpen);
  const setInspectorOpen = useShell((state) => state.setInspectorOpen);
  const setThreadQuery = useShell((state) => state.setThreadQuery);
  const listFilter = useShell((state) => state.listFilter);
  const setListFilter = useShell((state) => state.setListFilter);
  const canInspect = inspectorAvailable(location.pathname);
  const [mobile, setMobile] = useState(false);
  const [pendingPane, setPendingPane] = useState<MobilePane | null>(null);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [newCommunityOpen, setNewCommunityOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState("");
  const refreshingRef = useRef(false);
  const refreshRunRef = useRef(0);
  const mountedRef = useRef(true);
  const refreshTimeoutRef = useRef<number | null>(null);
  const refreshStatusTimerRef = useRef<number | null>(null);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const setFriendRequests = useSession((state) => state.setFriendRequests);
  const swipeTrackRef = useRef<HTMLDivElement | null>(null);
  const swipeInitializedRef = useRef(false);
  const programmaticScrollRef = useRef(false);
  const programmaticTimerRef = useRef<number | null>(null);

  const chatsActive =
    location.pathname === "/" ||
    location.pathname.startsWith("/chats") ||
    location.pathname.startsWith("/groups");
  const connectActive =
    location.pathname === "/connect" || location.pathname.startsWith("/network");
  const settingsActive =
    location.pathname.startsWith("/settings") || location.pathname.startsWith("/devices");
  const connectTo = session ? "/network" : "/connect";
  useGramSettings(session?.accountId ?? null);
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
  const youActive = settingsActive;
  const mobileSwipeMode =
    mobile && !threadOpen && (isListHome(location.pathname) || connectActive || youActive);
  // Keep the Chats list (header, search, pills, scroll position) and the tab bar mounted
  // in their final list layout underneath an open thread, so back transitions reveal the
  // real list instead of a thread-open layout that reflows when the pop completes.
  const mobileListUnderThread = mobile && threadOpen;
  const mobileListMounted = mobileSwipeMode || mobileListUnderThread;
  const activePane: MobilePane = connectActive ? "connect" : youActive ? "you" : "chats";
  const activePaneIndex = MOBILE_PANES.indexOf(activePane);
  const tabbarRef = useRef<HTMLElement | null>(null);
  const paneHref = (pane: MobilePane) =>
    pane === "connect" ? connectTo : pane === "you" ? "/settings" : "/chats";
  const showListFilters =
    !location.pathname.startsWith("/servers") && !location.pathname.startsWith("/i/");
  const navigateBackToChats = useCallback(() => {
    navigate("/chats");
  }, [navigate]);
  const mobileThread = useMobileThreadTransition({
    mobile,
    threadOpen,
    pathname: location.pathname,
    onNavigateBack: navigateBackToChats,
  });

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

  const syncTabIndicator = useCallback((progress: number) => {
    const bar = tabbarRef.current;
    if (!bar) return;
    const clamped = Math.min(MOBILE_PANES.length - 1, Math.max(0, progress));
    bar.style.setProperty("--tab-progress", clamped.toFixed(4));
  }, []);

  // Sync horizontal scroll-snap track position with the active route on mobile.
  useLayoutEffect(() => {
    if (!mobileSwipeMode) {
      swipeInitializedRef.current = false;
      setPendingPane(null);
      return;
    }
    const track = swipeTrackRef.current;
    if (!track) return;
    const width = track.clientWidth;
    if (width <= 0) return;
    const targetLeft = activePaneIndex * width;
    const alreadyAligned = Math.abs(track.scrollLeft - targetLeft) < 4;
    if (!swipeInitializedRef.current) {
      swipeInitializedRef.current = true;
      if (!alreadyAligned) {
        track.scrollLeft = targetLeft;
      }
      syncTabIndicator(track.scrollLeft / width);
      return;
    }
    if (alreadyAligned) {
      syncTabIndicator(track.scrollLeft / width);
      return;
    }
    programmaticScrollRef.current = true;
    if (programmaticTimerRef.current !== null) {
      window.clearTimeout(programmaticTimerRef.current);
    }
    if (typeof track.scrollTo === "function") {
      track.scrollTo({
        left: targetLeft,
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    } else {
      track.scrollLeft = targetLeft;
    }
    syncTabIndicator(track.scrollLeft / width);
    programmaticTimerRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false;
      programmaticTimerRef.current = null;
    }, 360);
  }, [mobileSwipeMode, activePaneIndex, syncTabIndicator]);

  // Keep the panes aligned and the tab indicator in sync when the viewport resizes.
  useEffect(() => {
    if (!mobileSwipeMode) return;
    const onResize = () => {
      const track = swipeTrackRef.current;
      if (!track || track.clientWidth <= 0) return;
      track.scrollLeft = activePaneIndex * track.clientWidth;
      syncTabIndicator(activePaneIndex);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [mobileSwipeMode, activePaneIndex, syncTabIndicator]);

  // Scroll-snap state sync (native scrollsnapchanging / scrollsnapchange with rAF + scrollend fallback).
  // The tab indicator follows the scroll position live, so it tracks the finger mid-swipe
  // and settles (or returns, on a cancelled swipe) with the native snap animation.
  useEffect(() => {
    if (!mobileSwipeMode) return;
    const track = swipeTrackRef.current;
    if (!track) return;

    const progress = () => {
      const width = track.clientWidth;
      return width > 0 ? track.scrollLeft / width : activePaneIndex;
    };
    const closestPane = (): MobilePane => {
      const width = track.clientWidth;
      if (width <= 0) return activePane;
      const index = Math.round(track.scrollLeft / width);
      return MOBILE_PANES[Math.min(MOBILE_PANES.length - 1, Math.max(0, index))] ?? activePane;
    };

    const commitPane = (pane: MobilePane) => {
      setPendingPane(null);
      if (!isSplashReleased()) return;
      if (programmaticScrollRef.current) return;
      if (pane === activePane) return;
      if (pane === "connect" && !connectActive) {
        navigate(connectTo);
      } else if (pane === "you") {
        navigate("/settings");
      } else if (pane === "chats" && !chatsActive) {
        navigate("/chats");
      }
    };

    const onSnapChanging = (event: Event) => {
      if (programmaticScrollRef.current) return;
      const pane = paneFromTarget((event as SnapEvent).snapTargetInline);
      if (pane) setPendingPane(pane);
    };

    const onSnapChange = (event: Event) => {
      const pane = paneFromTarget((event as SnapEvent).snapTargetInline) ?? closestPane();
      commitPane(pane);
    };

    const supportsSnapEvents =
      typeof HTMLElement !== "undefined" && "onscrollsnapchange" in HTMLElement.prototype;

    track.addEventListener("scrollsnapchanging", onSnapChanging);
    track.addEventListener("scrollsnapchange", onSnapChange);

    let rafId: number | null = null;
    let scrollTimer: number | null = null;

    const onScroll = () => {
      syncTabIndicator(progress());
      if (supportsSnapEvents || programmaticScrollRef.current) return;
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          setPendingPane(closestPane());
        });
      }
      if (scrollTimer !== null) window.clearTimeout(scrollTimer);
      scrollTimer = window.setTimeout(() => {
        scrollTimer = null;
        commitPane(closestPane());
      }, 120);
    };

    const onScrollEnd = () => {
      syncTabIndicator(progress());
      if (supportsSnapEvents) return;
      if (scrollTimer !== null) {
        window.clearTimeout(scrollTimer);
        scrollTimer = null;
      }
      commitPane(closestPane());
    };

    syncTabIndicator(progress());
    track.addEventListener("scroll", onScroll, { passive: true });
    track.addEventListener("scrollend", onScrollEnd);

    return () => {
      track.removeEventListener("scrollsnapchanging", onSnapChanging);
      track.removeEventListener("scrollsnapchange", onSnapChange);
      track.removeEventListener("scroll", onScroll);
      track.removeEventListener("scrollend", onScrollEnd);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (scrollTimer !== null) window.clearTimeout(scrollTimer);
    };
  }, [
    mobileSwipeMode,
    activePane,
    activePaneIndex,
    connectActive,
    chatsActive,
    connectTo,
    navigate,
    syncTabIndicator,
  ]);

  useEffect(() => {
    return () => {
      if (programmaticTimerRef.current !== null) {
        window.clearTimeout(programmaticTimerRef.current);
      }
    };
  }, []);

  // Manual refresh: re-check the wallet session, then pull inbox (new DMs/groups),
  // friend requests, and the latest messages for known threads.
  const refreshAll = async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    const runId = ++refreshRunRef.current;
    const runIsCurrent = () => mountedRef.current && refreshRunRef.current === runId;
    setRefreshing(true);
    setRefreshStatus("Refreshing chats");
    window.dispatchEvent(new Event(MANUAL_REFRESH_EVENT));
    if (refreshStatusTimerRef.current !== null) {
      window.clearTimeout(refreshStatusTimerRef.current);
      refreshStatusTimerRef.current = null;
    }
    let ok = true;
    let failureMessage = "";
    let timedOut = false;
    let linkPending = false;
    // B1: the account can log out, switch wallets, or log in while a refresh is
    // awaiting the network. Re-check the live session after every await and
    // before every store write so a stale refresh never writes the previous
    // account's data (or session) back. A timed-out run is also not current, so
    // it cannot clobber a newer refresh.
    let stale = false;
    const startSession = useSession.getState().session;

    const work = (async () => {
      let current = startSession;
      if (!current) {
        const restored = await runtime.connector.restore().catch(() => null);
        if (!runIsCurrent()) {
          stale = true;
          return;
        }
        // Signed-out path: only adopt the restored wallet if nobody logged in meanwhile.
        if (useSession.getState().session !== null) {
          stale = true;
        } else if (restored) {
          try {
            current = assertMainnetSession(restored);
            if (!runIsCurrent() || useSession.getState().session !== null) {
              stale = true;
              current = null;
            } else {
              setSession(current);
              const accountId = current.accountId;
              void resolveWalletProfile(accountId, runtime.profileProviders)
                .then((profile) => {
                  if (!runIsCurrent()) return;
                  if (useSession.getState().session?.accountId !== accountId) return;
                  setProfile(accountId, profile);
                })
                .catch(() => {});
            }
          } catch {
            current = null;
          }
        }
      }
      if (!stale && current) {
        // Signed-in path (or freshly restored): every step must still belong to this account.
        const self = current.accountId;
        const stillCurrent = () =>
          runIsCurrent() && useSession.getState().session?.accountId === self;
        if (!stillCurrent()) stale = true;
        if (!stale) {
          // Passive refresh: never wait on an interactive HashPack device-link signature.
          await runtime.chat.ensureReady(current, { interactiveDeviceLink: false });
          if (!stillCurrent()) stale = true;
        }
        if (!stale) {
          // Also pull server-synced groups (GET /v1/conversations), friend requests,
          // and directory updates for this account.
          await runtime.chat.refreshAll();
          if (!stillCurrent()) stale = true;
        }
        let opened: string[] = [];
        if (!stale) {
          opened = await runtime.chat.pollInbox({ interactiveDeviceLink: false });
          if (!stillCurrent()) stale = true;
        }
        if (!stale) {
          const requests = await runtime.chat
            .refreshFriendRequests({ interactiveDeviceLink: false })
            .catch(() => null);
          if (!stillCurrent()) stale = true;
          else if (requests) setFriendRequests(requests);
        }

        if (!stale) {
          const store = useSession.getState();
          const dmPeers = new Set<string>([self]);
          for (const id of Object.keys(store.threads)) {
            if (!id.startsWith("group:")) dmPeers.add(id);
          }
          const groups = runtime.chat.listGroups().filter((group) => group.kind === "group");
          const groupIds = new Set(groups.map((group) => group.id));
          for (const id of opened) {
            if (!groupIds.has(id) && !id.startsWith("group:")) dmPeers.add(id);
          }
          await Promise.all([
            ...[...dmPeers].map(async (peer) => {
              try {
                const loaded = await runtime.chat.loadThread(peer, { interactiveDeviceLink: false });
                if (!stillCurrent()) {
                  stale = true;
                  return;
                }
                const state = useSession.getState();
                if (peer === self || !state.threads[peer]) state.setThread(peer, loaded);
                else if (loaded.length > 0) state.mergeThread(peer, loaded);
              } catch {
                // Keep the cached thread if one peer fails to load.
              }
            }),
            ...groups.map(async (group) => {
              try {
                const loaded = await runtime.chat.loadGroupThread(group.id, {
                  interactiveDeviceLink: false,
                });
                if (!stillCurrent()) {
                  stale = true;
                  return;
                }
                if (loaded.length > 0) {
                  useSession.getState().mergeThread(groupThreadKey(group.id), loaded);
                }
              } catch {
                // Keep the cached group thread if it fails to load.
              }
            }),
          ]);
          if (!stillCurrent()) stale = true;
        }
        if (!stale && runtime.chat.deviceLinkPending?.()) linkPending = true;
      }
    })();

    let timer: number | null = null;
    try {
      const outcome = await Promise.race([
        work.then(
          () => "done" as const,
          (cause: unknown) => {
            failureMessage = cause instanceof Error ? cause.message : "";
            return "error" as const;
          },
        ),
        new Promise<"timeout">((resolve) => {
          timer = window.setTimeout(() => resolve("timeout"), currentRefreshTimeoutMs());
          refreshTimeoutRef.current = timer;
        }),
      ]);
      if (outcome === "timeout") {
        timedOut = true;
        ok = false;
        // Abandon this run so its late completion cannot write UI state or clear a newer spinner.
        if (refreshRunRef.current === runId) refreshRunRef.current += 1;
      } else if (outcome === "error") {
        ok = false;
      }
    } finally {
      if (timer !== null) window.clearTimeout(timer);
      if (refreshTimeoutRef.current === timer) refreshTimeoutRef.current = null;
      const ownsSpinner =
        mountedRef.current &&
        (timedOut ? refreshRunRef.current === runId + 1 : refreshRunRef.current === runId);
      if (ownsSpinner) {
      refreshingRef.current = false;
      setRefreshing(false);
      if (stale && !timedOut) {
        // The session changed mid-refresh: don't announce a result for the old account.
        setRefreshStatus("");
      } else if (timedOut) {
        // A logout / wallet switch during the refresh wins: don't announce the old run.
        setRefreshStatus(stale ? "" : "Refresh timed out. Try again.");
        refreshStatusTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current) return;
          setRefreshStatus("");
          refreshStatusTimerRef.current = null;
        }, 3000);
      } else if (linkPending) {
        setRefreshStatus(DEVICE_LINK_REFRESH_NOTICE);
        refreshStatusTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current) return;
          setRefreshStatus("");
          refreshStatusTimerRef.current = null;
        }, 3000);
      } else {
        const interrupted =
          !ok && /Connection interrupted while returning from your wallet/i.test(failureMessage);
        setRefreshStatus(
          ok
            ? "Chats refreshed"
            : interrupted
              ? failureMessage
              : "Couldn't refresh chats. Try again.",
        );
        refreshStatusTimerRef.current = window.setTimeout(() => {
          if (!mountedRef.current) return;
          setRefreshStatus("");
          refreshStatusTimerRef.current = null;
        }, 3000);
      }
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshRunRef.current += 1;
      refreshingRef.current = false;
      if (refreshTimeoutRef.current !== null) {
        window.clearTimeout(refreshTimeoutRef.current);
        refreshTimeoutRef.current = null;
      }
      if (refreshStatusTimerRef.current !== null) {
        window.clearTimeout(refreshStatusTimerRef.current);
        refreshStatusTimerRef.current = null;
      }
    };
  }, []);

  const refreshAccountId = session?.accountId ?? null;
  useEffect(() => {
    // Logout or wallet switch clears any leftover refresh status (e.g. "Refresh timed out").
    setRefreshStatus("");
    if (refreshStatusTimerRef.current !== null) {
      window.clearTimeout(refreshStatusTimerRef.current);
      refreshStatusTimerRef.current = null;
    }
  }, [refreshAccountId]);

  const onRefresh = () => {
    void refreshAll();
  };
  const mobileChatsPaneRef = useRef<HTMLElement | null>(null);
  const pullRefresh = usePullToRefresh({
    scrollerRef: mobileChatsPaneRef,
    enabled: mobile && mobileListMounted,
    refreshing,
    onRefresh: () => refreshAll(),
  });
  // iOS-style large title collapse: progress 0..1 follows the chats pane scroll.
  useEffect(() => {
    const pane = mobileChatsPaneRef.current;
    if (!pane) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const range = 44;
      const progress = Math.max(0, Math.min(1, pane.scrollTop / range));
      pane.style.setProperty("--chats-collapse", progress.toFixed(3));
      pane.classList.toggle("is-collapsed", progress >= 0.6);
    };
    const onScroll = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    update();
    pane.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      pane.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [mobile, mobileListMounted]);

  const chatListBody = (
    <>
      <div className="sidebar-search" role="search">
        <SearchPill
          state={{ value: search, autoPrefix: searchAutoPrefix }}
          onStateChange={setSearchState}
          ariaLabel="Search chats or 0.0.x"
          placeholder="Search chats or 0.0.x"
        />
      </div>
      {showListFilters && !resolveSearchQuery({ value: search, autoPrefix: searchAutoPrefix }) ? (
        <ChatFilterPills
          selected={listFilter}
          onSelect={setListFilter}
          incomingRequestCount={incomingRequestCount}
        />
      ) : null}
      {session ? <ConversationSidebar /> : <SignedOutChatsEmpty />}
    </>
  );

  const mobileChatsChrome = mobile ? (
    <>
      <div className="mobile-chats-topbar">
        <MobileMoreMenu refreshing={refreshing} onRefresh={onRefresh} />
        <span className="mobile-chats-compact-title" aria-hidden="true">
          Chats
        </span>
        <div className="mobile-chats-topbar-end">
          {session ? (
            <button
              type="button"
              className="mobile-new-chat-btn"
              aria-label="New chat"
              title="New chat"
              aria-haspopup="dialog"
              aria-expanded={newChatOpen}
              onClick={() => setNewChatOpen(true)}
            >
              <PlusIcon />
            </button>
          ) : (
            <Link
              to={connectTo}
              className="mobile-new-chat-btn"
              aria-label="New chat"
              title="New chat"
            >
              <PlusIcon />
            </Link>
          )}
          {session ? <NotificationBell placement="mobile" /> : null}
        </div>
      </div>
      <h1 className="mobile-chats-title">Chats</h1>
    </>
  ) : null;

  return (
    <div className="app-frame">
      <a className="skip-link visually-hidden" href="#main-stage">
        Skip to main content
      </a>
      <div
        className={`split-shell${canInspect && inspectorOpen ? " with-inspector" : ""}${
          mobileDetail ? " mobile-detail" : ""
        }${isChatCanvas(location.pathname) ? " chat-open" : ""}${
          threadOpen ? " thread-open" : ""
        }${mobileSwipeMode ? " mobile-swipe" : ""}${
          mobileThread.active ? ` thread-phase-${mobileThread.phase}` : ""
        }`}
        data-thread-phase={mobileThread.active ? mobileThread.phase : undefined}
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
          </div>
        </nav>
        {mobileListMounted ? (
          <main
            id={mobileListUnderThread ? undefined : "main-stage"}
            tabIndex={-1}
            ref={mobileListUnderThread ? mobileThread.underlayRef : undefined}
            className={`mobile-swipe-stage${mobileListUnderThread ? " mobile-thread-underlay" : ""}`}
            aria-hidden={mobileListUnderThread || undefined}
            inert={mobileListUnderThread || undefined}
          >
            <div
              ref={swipeTrackRef}
              className="mobile-swipe-track"
              data-testid="mobile-swipe-track"
            >
              <section
                className="mobile-swipe-pane mobile-connect-pane"
                data-pane="connect"
                aria-label="Contacts"
                aria-hidden={activePane !== "connect" || undefined}
                inert={activePane !== "connect" || undefined}
              >
                <div className="mobile-swipe-pane-inner center-stage">
                  {connectActive ? children : session ? <NetworkPage /> : <ConnectPage />}
                </div>
              </section>
              <section
                ref={mobileChatsPaneRef}
                className={`mobile-swipe-pane mobile-chats-pane${
                  pullRefresh.state !== "idle" ? ` is-pull-${pullRefresh.state}` : ""
                }`}
                data-pane="chats"
                aria-label="Chats"
                aria-hidden={activePane !== "chats" || undefined}
                inert={activePane !== "chats" || undefined}
              >
                <div
                  className="chats-pull-indicator"
                  data-testid="chats-pull-indicator"
                  aria-hidden="true"
                  style={{
                    opacity: pullRefresh.state === "refreshing" ? 1 : pullRefresh.progress,
                    transform: `translate(-50%, ${Math.round(pullRefresh.pull - 36)}px) rotate(${Math.round(pullRefresh.progress * 270)}deg)`,
                  }}
                >
                  <span
                    className={`chats-pull-spinner${pullRefresh.state === "refreshing" ? " is-spinning" : ""}`}
                  >
                    <RefreshIcon />
                  </span>
                </div>
                <div
                  className="mobile-swipe-pane-inner chat-list-pane"
                  style={
                    pullRefresh.pull > 0
                      ? { translate: `0 ${pullRefresh.pull}px` }
                      : undefined
                  }
                >
                  {mobileChatsChrome}
                  {chatListBody}
                </div>
              </section>
              <section
                className="mobile-swipe-pane mobile-you-pane"
                data-pane="you"
                aria-label="You"
                aria-hidden={activePane !== "you" || undefined}
                inert={activePane !== "you" || undefined}
              >
                <div className="mobile-swipe-pane-inner center-stage">
                  {youActive ? children : <SettingsPage />}
                </div>
              </section>
            </div>
            {mobileListMounted ? (
              <MobileTabBar
                ref={tabbarRef}
                underThread={mobileListUnderThread}
                activePane={activePane}
                pendingPane={pendingPane}
                hrefFor={paneHref}
                unreadTotal={unreadTotal}
                initialProgress={activePaneIndex}
              />
            ) : null}
          </main>
        ) : null}
        {mobileListMounted ? null : (
          <>
            <aside
              ref={mobileThread.active ? mobileThread.underlayRef : undefined}
              className={`chat-list-pane${mobileThread.active ? " mobile-thread-underlay" : ""}`}
              aria-hidden={mobileThread.active || undefined}
              inert={mobileThread.active || undefined}
            >
              {!mobile ? (
                <div className="chat-list-header">
                  <div className="chat-list-header-left">
                    <h1 className="chat-list-title">Chats</h1>
                    <RefreshButton refreshing={refreshing} onRefresh={onRefresh} />
                    {session ? <NotificationBell placement="desktop" /> : null}
                  </div>
                  <div className="chat-list-header-actions">
                    <DesktopAccountMenu />
                    {session ? (
                      <button
                        type="button"
                        className="mobile-new-chat-btn"
                        aria-label="New chat"
                        aria-haspopup="dialog"
                        aria-expanded={newChatOpen}
                        onClick={() => setNewChatOpen(true)}
                      >
                        <PlusIcon />
                      </button>
                    ) : (
                      <Link className="mobile-new-chat-btn" to={connectTo} aria-label="New chat">
                        <PlusIcon />
                      </Link>
                    )}
                  </div>
                </div>
              ) : null}
              {chatListBody}
            </aside>
            {mobileThread.active ? (
              <div
                ref={mobileThread.scrimRef}
                className="mobile-thread-scrim"
                aria-hidden="true"
              />
            ) : null}
            <MobileThreadContext.Provider value={mobileThread.active ? mobileThread.triggerBack : null}>
              <main
                id="main-stage"
                ref={mobileThread.active ? mobileThread.overlayRef : undefined}
                tabIndex={-1}
                className={`center-stage${mobileThread.active ? " mobile-thread-overlay" : ""}`}
                {...(mobileThread.active ? mobileThread.overlayHandlers : {})}
              >
                {children}
              </main>
            </MobileThreadContext.Provider>
          </>
        )}
        {mobileListUnderThread ? (
          <>
            <div
              ref={mobileThread.scrimRef}
              className="mobile-thread-scrim"
              aria-hidden="true"
            />
            <MobileThreadContext.Provider value={mobileThread.triggerBack}>
              <main
                id="main-stage"
                ref={mobileThread.overlayRef}
                tabIndex={-1}
                className="center-stage mobile-thread-overlay"
                {...mobileThread.overlayHandlers}
              >
                {children}
              </main>
            </MobileThreadContext.Provider>
          </>
        ) : null}
        {canInspect && inspectorOpen ? <ThreadInspector /> : null}
      </div>
      <p className="sr-only refresh-live" role="status" aria-live="polite">
        {refreshStatus}
      </p>
      <DeviceLinkRetryBanner />
      <ProfileCardHost />
      <NewChatSheet
        open={newChatOpen && Boolean(session)}
        onClose={() => setNewChatOpen(false)}
        onOpenNewCommunity={() => setNewCommunityOpen(true)}
      />
      <NewCommunityFlow
        open={newCommunityOpen && Boolean(session)}
        onClose={() => setNewCommunityOpen(false)}
      />
    </div>
  );
}
