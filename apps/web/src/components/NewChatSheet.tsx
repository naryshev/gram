import { confirmIfFramed, isEmbeddedWindow, runAfterFramedConfirmation } from "./FramedConfirm.js";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { APP_ORIGIN } from "../lib/config.js";
import {
  contactMatches,
  groupContacts,
  INDEX_LETTERS,
} from "../lib/contact-groups.js";
import {
  fetchExploreWallet,
  fetchExploreWallets,
  parseExploreQuery,
  walletViewFromLookup,
  type ExploreWalletView,
} from "../lib/explore.js";
import { bookmarkFriend, mergedFriendsList, relationshipForAccount } from "../lib/friends.js";
import { formatHandle } from "../lib/handles.js";
import { EVM_ACCOUNT_MESSAGE } from "../lib/account.js";
import {
  WALLET_SEARCH_UNAVAILABLE,
  walletSearchErrorMessage,
} from "../lib/wallet-search-errors.js";
import { openOrStartDm } from "../lib/pending-dms-store.js";
import { viewProfile } from "../lib/profile.js";
import { SEARCH_DEBOUNCE_MS } from "../lib/sidebar-search.js";
import {
  EMPTY_SMART_SEARCH,
  resolveSearchQuery,
  type SmartSearchState,
} from "../lib/smart-search.js";
import { useSession } from "../state/session.js";
import { ThreadAvatar } from "./ConversationSidebar.js";
import { FriendRequestInlineForm } from "./FriendRequestInlineForm.js";
import { NewGroupChatCard } from "./NewGroupChatCard.js";
import { useRuntime } from "./RuntimeProvider.js";
import { SearchPill } from "./SearchPill.js";
import { VerifiedMark } from "./VerifiedMark.js";

type SheetView = "main" | "group" | "add-friend";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path
        d="M6 6l12 12M18 6 6 18"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path fill="currentColor" d="M14.7 6.3 9 12l5.7 5.7-1.4 1.4L6.2 12l7.1-7.1 1.4 1.4Z" />
    </svg>
  );
}

function GroupIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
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

function AddFriendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <circle cx="10" cy="8" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.9" />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        d="M3.5 19.5c0-3.2 2.9-5.5 6.5-5.5 1.3 0 2.5.3 3.5.8M18 14v6M15 17h6"
      />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"
      />
    </svg>
  );
}

function HelpIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.9" />
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        d="M9.6 9.3a2.5 2.5 0 1 1 3.4 2.3c-.7.3-1 .8-1 1.5v.4"
      />
      <circle cx="12" cy="16.8" r="1.1" fill="currentColor" />
    </svg>
  );
}

function MessageIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8A2.5 2.5 0 0 1 17.5 16H9l-4.2 3.4A.8.8 0 0 1 3.5 18.8V5.5Z"
      />
    </svg>
  );
}

/** Same onGram check logic as the sidebar rows: shown when the wallet has an active Gram device. */
function GramCheck({ accountId }: { accountId: string }) {
  const runtime = useRuntime();
  const [verified, setVerified] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setVerified(false);
    void runtime.chat
      .lookupWallet(accountId)
      .then((lookup) => {
        if (!cancelled) setVerified(Boolean(lookup.gramDeviceActive));
      })
      .catch(() => {
        if (!cancelled) setVerified(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, runtime.chat]);
  return verified ? <VerifiedMark tone="gold" /> : null;
}

interface ContactRowData {
  accountId: string;
  label: string;
  handle: string | null;
}

function useContactLabel(accountId: string, nickname = ""): { label: string; handle: string | null; bio: string | null } {
  const profile = useWalletProfile(accountId);
  const view = viewProfile(accountId, profile.data ?? null);
  const handle = view.source === "wallet" ? formatHandle(view.displayName) : null;
  return { label: nickname || handle || accountId, handle, bio: view.bio ?? null };
}

function ContactRow({
  accountId,
  nickname,
  self,
  onOpen,
  onLabel,
}: {
  accountId: string;
  nickname?: string;
  self?: boolean;
  onOpen: (accountId: string) => void;
  onLabel?: (accountId: string, label: string, handle: string | null) => void;
}) {
  const info = useContactLabel(accountId, nickname);
  const label = self ? "You" : info.label;
  useEffect(() => {
    onLabel?.(accountId, info.label, info.handle);
  }, [accountId, info.label, info.handle, onLabel]);
  const subtitle = self ? "Message yourself" : info.bio?.trim() || accountId;
  return (
    <button
      type="button"
      className="new-chat-contact"
      aria-label={self ? "You, message yourself" : `Message ${label}`}
      onClick={() => onOpen(accountId)}
    >
      <ThreadAvatar accountId={accountId} label={label} fallback={self ? "You" : undefined} />
      <span className="new-chat-contact-copy">
        <span className="thread-row-title new-chat-contact-title">
          <b>{label}</b>
          <GramCheck accountId={accountId} />
        </span>
        <small>{subtitle}</small>
      </span>
    </button>
  );
}

function CommunityIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M12 11a3 3 0 1 1 0-6 3 3 0 0 1 0 6Zm-6.5 1a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5Zm13 0a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5ZM7.5 19v-.7c0-2 2-3.5 4.5-3.5s4.5 1.5 4.5 3.5V19h-9ZM2 19v-.5c0-1.6 1.5-2.8 3.5-2.8.8 0 1.5.2 2.1.5-.8.8-1.3 1.7-1.3 2.8H2Zm15.7 0c0-1.1-.5-2-1.3-2.8.6-.3 1.3-.5 2.1-.5 2 0 3.5 1.2 3.5 2.8V19h-4.3Z"
      />
    </svg>
  );
}

export function NewChatSheet({
  open,
  onClose,
  onOpenNewCommunity,
}: {
  open: boolean;
  onClose: () => void;
  onOpenNewCommunity?: () => void;
}) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const session = useSession((state) => state.session);
  const friendRequests = useSession((state) => state.friendRequests);
  const dialogRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<SheetView>("main");
  const [search, setSearch] = useState<SmartSearchState>(EMPTY_SMART_SEARCH);
  const [labels, setLabels] = useState<Record<string, { label: string; handle: string | null }>>({});
  const [status, setStatus] = useState("");
  const [inviteCopied, setInviteCopied] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [resolved, setResolved] = useState<ExploreWalletView | null>(null);
  const [directory, setDirectory] = useState<ExploreWalletView[]>([]);
  const [lookupError, setLookupError] = useState("");
  const [lookupRetry, setLookupRetry] = useState(0);
  const [resolving, setResolving] = useState(false);
  const [composing, setComposing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeLetter, setActiveLetter] = useState<string | null>(null);
  const dragRef = useRef<{ startY: number; dy: number } | null>(null);

  const query = resolveSearchQuery(search);
  const searching = query.length > 0;

  // Mount/unmount with the slide transition.
  useEffect(() => {
    if (open) {
      setMounted(true);
      const id = requestAnimationFrame(() => setVisible(true));
      return () => cancelAnimationFrame(id);
    }
    setVisible(false);
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), 320);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Reset state each time the sheet opens; restore focus when it closes.
  useEffect(() => {
    if (open) {
      restoreFocusRef.current = document.activeElement as HTMLElement | null;
      setView("main");
      setSearch(EMPTY_SMART_SEARCH);
      setStatus("");
      setInviteCopied(false);
      setHelpOpen(false);
      setComposing(null);
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current.focus?.();
      restoreFocusRef.current = null;
    }
  }, [open]);

  // Escape closes; Tab is trapped inside the dialog.
  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !visible) return;
    dialogRef.current?.focus();
  }, [open, visible]);

  const selfId = session?.accountId ?? "";
  const friends = useMemo(
    () => (selfId ? mergedFriendsList(selfId, friendRequests.friends) : []),
    [selfId, friendRequests.friends],
  );

  const onLabel = useCallback((accountId: string, label: string, handle: string | null) => {
    setLabels((prev) =>
      prev[accountId]?.label === label && prev[accountId]?.handle === handle
        ? prev
        : { ...prev, [accountId]: { label, handle } },
    );
  }, []);

  const contacts: Array<ContactRowData & { nickname: string }> = friends.map((friend) => ({
    accountId: friend.accountId,
    nickname: friend.nickname,
    label: labels[friend.accountId]?.label || friend.nickname || friend.accountId,
    handle: labels[friend.accountId]?.handle ?? null,
  }));
  const sections = groupContacts(contacts);
  const lettersWithContacts = new Set(sections.map((section) => section.letter));

  const filtered = searching
    ? contacts.filter((contact) =>
        contactMatches(query, contact.label, contact.handle, contact.accountId, contact.nickname),
      )
    : [];
  const selfMatches =
    searching && contactMatches(query, "You", selfId, labels[selfId]?.handle ?? null);
  const filteredSections = groupContacts(filtered);
  const hasContactResults = filtered.length > 0 || selfMatches;

  // Resolve the query: exact 0.0.x / handle lookup plus the directory prefix
  // list, the same sources the sidebar search uses.
  useEffect(() => {
    setResolved(null);
    setDirectory([]);
    setLookupError("");
    setComposing(null);
    if (!searching || !session) {
      setResolving(false);
      return;
    }
    if (/^0x/i.test(query.trim())) {
      setResolving(false);
      return;
    }
    const parsed = parseExploreQuery(query);
    let cancelled = false;
    setResolving(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        let view: ExploreWalletView | null = null;
        let failure: unknown = null;
        let unavailable = false;
        const listed: ExploreWalletView[] = [];
        if (runtime.apiUrl) {
          if (parsed.ok) {
            try {
              const exact = await fetchExploreWallet({
                apiUrl: runtime.apiUrl,
                accountOrHandle: parsed.value,
              });
              if (exact.ok) view = exact.data;
              else if ("unavailable" in exact) unavailable = true;
            } catch (cause) {
              failure = cause;
            }
          }
          try {
            const list = await fetchExploreWallets({
              apiUrl: runtime.apiUrl,
              q: query.trim(),
            });
            if (list.ok) listed.push(...list.data.items);
            else unavailable = true;
          } catch (cause) {
            failure = failure ?? cause;
          }
        }
        // Mirror Node fallback for an exact native account when the API had no answer.
        if (!view && parsed.ok && parsed.kind === "account") {
          try {
            const lookup = await runtime.chat.lookupWallet(parsed.value);
            view = walletViewFromLookup(lookup);
          } catch (cause) {
            failure = failure ?? cause;
          }
        }
        if (cancelled) return;
        const exactView = view && view.account !== session.accountId ? view : null;
        const rows = listed.filter(
          (item, index) =>
            item.account !== session.accountId &&
            item.account !== exactView?.account &&
            listed.findIndex((other) => other.account === item.account) === index,
        );
        setResolved(exactView);
        setDirectory(rows);
        if (!exactView && rows.length === 0 && (failure !== null || unavailable)) {
          setLookupError(
            failure !== null ? walletSearchErrorMessage(failure) : WALLET_SEARCH_UNAVAILABLE,
          );
        }
        setResolving(false);
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, searching, runtime.apiUrl, runtime.chat, session, lookupRetry]);

  async function openDm(accountId: string) {
    if (!session) return;
    setBusy(true);
    setStatus("");
    try {
      const opened = await openOrStartDm(runtime.chat, session.accountId, accountId);
      if (!opened.ok) {
        setStatus(opened.message);
        return;
      }
      onClose();
      navigate(`/chats/${opened.accountId}`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not open that chat.");
    } finally {
      setBusy(false);
    }
  }

  async function copyInvite() {
    const link = `${APP_ORIGIN}/connect`;
    try {
      await navigator.clipboard.writeText(link);
      setInviteCopied(true);
      setStatus("");
    } catch {
      setStatus(link);
    }
  }

  function startAddFriend(accountId: string) {
    if (!session) return;
    if (runtime.chat.apiConfigured()) {
      setComposing(accountId);
      return;
    }
    runAfterFramedConfirmation(`Bookmark ${accountId} as a friend?`, () => {
      try {
        bookmarkFriend(session.accountId, accountId);
        setStatus("Added to friends.");
      } catch (cause) {
        setStatus(cause instanceof Error ? cause.message : "Could not add that friend.");
      }
    });
  }

  async function sendRequest(accountId: string, intro: string) {
    if (isEmbeddedWindow() && !(await confirmIfFramed(`Send a friend request to ${accountId}?`))) return;
    setBusy(true);
    try {
      await runtime.chat.sendFriendRequest(accountId, intro);
      setComposing(null);
      setStatus("Request sent.");
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not send friend request.");
    } finally {
      setBusy(false);
    }
  }

  function jumpToLetter(letter: string) {
    const body = bodyRef.current;
    if (!body) return;
    const target = body.querySelector<HTMLElement>(`[data-letter="${letter}"]`);
    if (!target) return;
    setActiveLetter(letter);
    const top = target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    body.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }

  function letterFromPointer(event: ReactPointerEvent<HTMLElement>): string | null {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientY - rect.top) / Math.max(1, rect.height);
    const index = Math.min(INDEX_LETTERS.length - 1, Math.max(0, Math.floor(ratio * INDEX_LETTERS.length)));
    return INDEX_LETTERS[index] ?? null;
  }

  function onIndexPointer(event: ReactPointerEvent<HTMLElement>) {
    const letter = letterFromPointer(event);
    if (!letter) return;
    if (lettersWithContacts.has(letter)) {
      jumpToLetter(letter);
      return;
    }
    // Empty letter: jump to the next section that has contacts.
    const start = INDEX_LETTERS.indexOf(letter);
    const next = INDEX_LETTERS.slice(start).find((item) => lettersWithContacts.has(item));
    if (next) jumpToLetter(next);
  }

  // Swipe down on the header to dismiss.
  function onHeaderPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (event.pointerType === "mouse") return;
    dragRef.current = { startY: event.clientY, dy: 0 };
  }
  function onHeaderPointerMove(event: ReactPointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    const sheet = sheetRef.current;
    if (!drag || !sheet) return;
    drag.dy = Math.max(0, event.clientY - drag.startY);
    if (!prefersReducedMotion()) sheet.style.transform = `translateY(${drag.dy}px)`;
  }
  function onHeaderPointerUp() {
    const drag = dragRef.current;
    dragRef.current = null;
    const sheet = sheetRef.current;
    if (sheet) sheet.style.transform = "";
    if (drag && drag.dy > 90) onClose();
  }

  if (!mounted || !session) return null;

  const resolvedRelationship = resolved
    ? relationshipForAccount(session.accountId, resolved.account, friendRequests)
    : null;
  const resolvedLabel = resolved ? resolved.handle ? formatHandle(resolved.handle) : resolved.account : "";
  const resolvedListed = resolved ? filtered.some((c) => c.accountId === resolved.account) : false;

  const evmQuery = searching && /^0x/i.test(query.trim());
  const parsedQuery = searching ? parseExploreQuery(query) : null;
  const directoryRows = directory.filter(
    (item) => !filtered.some((contact) => contact.accountId === item.account),
  );
  const noWalletResults =
    searching && !resolving && !resolved && directoryRows.length === 0 && !lookupError && !evmQuery;
  const unknownAccount = noWalletResults && parsedQuery?.ok === true && parsedQuery.kind === "account";
  const lookupStatus = (
    <>
      {searching && resolving ? (
        <p className="hint new-chat-search-loading" role="status">
          Searching…
        </p>
      ) : null}
      {evmQuery ? (
        <p className="hint err" role="alert">
          {EVM_ACCOUNT_MESSAGE}
        </p>
      ) : null}
      {searching && !resolving && lookupError ? (
        <p className="hint err new-chat-search-error" role="alert">
          {lookupError}{" "}
          <button
            type="button"
            className="ghost compact new-chat-search-retry"
            onClick={() => setLookupRetry((tick) => tick + 1)}
          >
            Retry
          </button>
        </p>
      ) : null}
      {noWalletResults && (view === "add-friend" || !hasContactResults) ? (
        <p className="note new-chat-search-empty">
          {unknownAccount
            ? "No Hedera account " + query.trim() + " was found on mainnet."
            : "No Gram wallet found for “" + query + "”."}
        </p>
      ) : null}
    </>
  );
  const directoryList =
    directoryRows.length > 0 ? (
      <div className="new-chat-card new-chat-contacts new-chat-directory" role="group" aria-label="Wallets">
        {directoryRows.map((item) => (
          <ContactRow
            key={item.account}
            accountId={item.account}
            onOpen={(id) => void openDm(id)}
          />
        ))}
      </div>
    ) : null;

  const optionsCard = (
    <div className="new-chat-card" role="group" aria-label="New chat options">
      <button type="button" className="new-chat-option" onClick={() => setView("group")}>
        <span className="new-chat-option-icon"><GroupIcon /></span>
        <span>New group</span>
      </button>
      <button type="button" className="new-chat-option" onClick={() => setView("add-friend")}>
        <span className="new-chat-option-icon"><AddFriendIcon /></span>
        <span>Add friend</span>
      </button>
      {onOpenNewCommunity ? (
        <button
          type="button"
          className="new-chat-option new-chat-option-multiline"
          onClick={() => {
            onClose();
            onOpenNewCommunity();
          }}
        >
          <span className="new-chat-option-icon"><CommunityIcon /></span>
          <span className="new-chat-option-copy">
            <span>New community</span>
            <small>Bring together topic-based groups</small>
          </span>
        </button>
      ) : null}
      <button type="button" className="new-chat-option" onClick={() => void copyInvite()}>
        <span className="new-chat-option-icon"><LinkIcon /></span>
        <span>{inviteCopied ? "Invite link copied" : "Share invite link"}</span>
      </button>
    </div>
  );

  const index = !searching && view === "main" ? (
    <div
      className="new-chat-index"
      role="navigation"
      aria-label="Contact index"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        onIndexPointer(event);
      }}
      onPointerMove={(event) => {
        if (event.buttons > 0 || event.pressure > 0) onIndexPointer(event);
      }}
    >
      {INDEX_LETTERS.map((letter) => (
        <button
          key={letter}
          type="button"
          tabIndex={lettersWithContacts.has(letter) ? 0 : -1}
          className={`new-chat-index-letter${lettersWithContacts.has(letter) ? "" : " is-empty"}${
            activeLetter === letter ? " is-active" : ""
          }`}
          aria-label={`Jump to ${letter}`}
          disabled={!lettersWithContacts.has(letter)}
          onClick={() => jumpToLetter(letter)}
        >
          {letter}
        </button>
      ))}
    </div>
  ) : null;

  return (
    <div className={`new-chat-layer${visible ? " is-open" : ""}`} data-testid="new-chat-layer">
      <div className="new-chat-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        ref={dialogRef}
        className="new-chat-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div ref={sheetRef} className="new-chat-sheet-inner">
          <div
            className={`new-chat-titlebar${searching && view === "main" ? " is-collapsed" : ""}`}
            data-testid="new-chat-titlebar"
            onPointerDown={onHeaderPointerDown}
            onPointerMove={onHeaderPointerMove}
            onPointerUp={onHeaderPointerUp}
            onPointerCancel={onHeaderPointerUp}
          >
            <div className="new-chat-titlebar-inner">
              {view !== "main" ? (
                <button
                  type="button"
                  className="icon-btn new-chat-round-btn new-chat-back"
                  aria-label="Back to new chat"
                  onClick={() => setView("main")}
                >
                  <BackIcon />
                </button>
              ) : (
                <span className="new-chat-titlebar-spacer" aria-hidden="true" />
              )}
              <h2 id={titleId} className="new-chat-title">
                {view === "group" ? "New group" : view === "add-friend" ? "Add friend" : "New chat"}
              </h2>
              <button
                type="button"
                className="icon-btn new-chat-round-btn"
                aria-label="Close new chat"
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
          </div>

          {view === "main" ? (
            <div className="new-chat-search-row" role="search">
              <SearchPill
                state={search}
                onStateChange={setSearch}
                inputRef={searchRef}
                ariaLabel="Search contacts"
                placeholder="Name, 0.0.x, or name.hbar"
              />
              <button
                type="button"
                className="icon-btn new-chat-round-btn new-chat-search-close"
                aria-label="Close new chat"
                aria-hidden={searching ? undefined : true}
                tabIndex={searching ? 0 : -1}
                onClick={onClose}
              >
                <CloseIcon />
              </button>
            </div>
          ) : null}

          <div className="new-chat-body" ref={bodyRef}>
            {view === "group" ? <NewGroupChatCard /> : null}

            {view === "add-friend" ? (
              <div className="new-chat-add-friend">
                <p className="note">
                  Search for a wallet by 0.0.x or name.hbar, then send a friend request with an
                  optional intro message.
                </p>
                <div role="search">
                  <SearchPill
                    state={search}
                    onStateChange={setSearch}
                    ariaLabel="Find a wallet to add"
                    placeholder="Name, 0.0.x, or name.hbar"
                  />
                </div>
                {lookupStatus}
                {directoryList}
                {resolved ? (
                  <div className="new-chat-card">
                    <div className="new-chat-contact is-static">
                      <ThreadAvatar accountId={resolved.account} label={resolvedLabel} />
                      <span className="new-chat-contact-copy">
                        <span className="thread-row-title new-chat-contact-title">
                          <b>{resolvedLabel}</b>
                          {resolved.onGram ? <VerifiedMark tone="gold" /> : null}
                        </span>
                        <small>{resolved.account}</small>
                      </span>
                      {resolvedRelationship?.kind === "none" && composing !== resolved.account ? (
                        <button
                          type="button"
                          className="btn compact"
                          disabled={busy}
                          onClick={() => startAddFriend(resolved.account)}
                        >
                          Add Friend
                        </button>
                      ) : null}
                      {resolvedRelationship?.kind === "friends" ? (
                        <span className="request-status-pill">Friends</span>
                      ) : null}
                      {resolvedRelationship?.kind === "outgoing" ? (
                        <span className="request-status-pill">Request sent</span>
                      ) : null}
                    </div>
                    {composing === resolved.account ? (
                      <FriendRequestInlineForm
                        targetLabel={resolvedLabel}
                        busy={busy}
                        onSubmit={(intro) => sendRequest(resolved.account, intro)}
                        onCancel={() => setComposing(null)}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {view === "main" && !searching ? (
              <>
                {optionsCard}
                <h3 className="new-chat-section-label">Contacts on Gram</h3>
                <div className="new-chat-card new-chat-contacts">
                  <ContactRow accountId={selfId} self onOpen={(id) => void openDm(id)} onLabel={onLabel} />
                </div>
                {sections.map((section) => (
                  <section
                    key={section.letter}
                    className="new-chat-letter-section"
                    data-letter={section.letter}
                    aria-label={`Contacts ${section.letter}`}
                  >
                    <h4 className="new-chat-letter">{section.letter}</h4>
                    <div className="new-chat-card new-chat-contacts">
                      {section.contacts.map((contact) => (
                        <ContactRow
                          key={contact.accountId}
                          accountId={contact.accountId}
                          nickname={contact.nickname}
                          onOpen={(id) => void openDm(id)}
                          onLabel={onLabel}
                        />
                      ))}
                    </div>
                  </section>
                ))}
                {friends.length === 0 ? (
                  <p className="note new-chat-empty-note">
                    No friends yet. Use Add friend or search for a wallet to start chatting.
                  </p>
                ) : null}
              </>
            ) : null}

            {view === "main" && searching ? (
              <div className="new-chat-search-results" data-testid="new-chat-search-results">
                {hasContactResults ? (
                  <>
                    <h3 className="new-chat-section-label">Contacts on Gram</h3>
                    {selfMatches ? (
                      <div className="new-chat-card new-chat-contacts">
                        <ContactRow accountId={selfId} self onOpen={(id) => void openDm(id)} onLabel={onLabel} />
                      </div>
                    ) : null}
                    {filteredSections.map((section) => (
                      <div key={section.letter} className="new-chat-card new-chat-contacts">
                        {section.contacts.map((contact) => (
                          <ContactRow
                            key={contact.accountId}
                            accountId={contact.accountId}
                            nickname={contact.nickname}
                            onOpen={(id) => void openDm(id)}
                            onLabel={onLabel}
                          />
                        ))}
                      </div>
                    ))}
                  </>
                ) : null}

                {directoryList ? (
                  <>
                    <h3 className="new-chat-section-label">Wallets</h3>
                    {directoryList}
                  </>
                ) : null}
                {lookupStatus}

                <h3 className="new-chat-section-label">More</h3>
                <div className="new-chat-card" role="group" aria-label="More options">
                  {resolved && !resolvedListed ? (
                    <button
                      type="button"
                      className="new-chat-option"
                      disabled={busy}
                      onClick={() => void openDm(resolved.account)}
                    >
                      <span className="new-chat-option-icon"><MessageIcon /></span>
                      <span>Message {resolvedLabel}</span>
                    </button>
                  ) : null}
                  {resolved && composing === resolved.account ? (
                    <FriendRequestInlineForm
                      targetLabel={resolvedLabel}
                      busy={busy}
                      onSubmit={(intro) => sendRequest(resolved.account, intro)}
                      onCancel={() => setComposing(null)}
                    />
                  ) : null}
                  <button type="button" className="new-chat-option" onClick={() => void copyInvite()}>
                    <span className="new-chat-option-icon"><LinkIcon /></span>
                    <span>{inviteCopied ? "Invite link copied" : "Share invite link"}</span>
                  </button>
                  <button
                    type="button"
                    className="new-chat-option"
                    aria-expanded={helpOpen}
                    onClick={() => setHelpOpen((prev) => !prev)}
                  >
                    <span className="new-chat-option-icon"><HelpIcon /></span>
                    <span>Can&apos;t find a wallet?</span>
                  </button>
                  {helpOpen ? (
                    <p className="new-chat-help note" role="note">
                      People only show up on Gram after they sign in to Gram once with their Hedera
                      wallet. Send them your invite link, then search for their 0.0.x account or
                      name.hbar again.
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            {status ? (
              <p className="hint new-chat-status" role="status">
                {status}
              </p>
            ) : null}
          </div>
          {index}
        </div>
      </div>
    </div>
  );
}
