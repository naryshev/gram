import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { FriendRequestInlineForm } from "../components/FriendRequestInlineForm.js";
import { NewGroupChatCard } from "../components/NewGroupChatCard.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { VerifiedMark } from "../components/VerifiedMark.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { APP_ORIGIN } from "../lib/config.js";
import {
  HANDLE_SEARCH_NEEDS_API,
  fetchExploreWallet,
  fetchExploreWallets,
  parseExploreQuery,
  walletViewFromLookup,
  type ExploreFetchResult,
  type ExploreWalletView,
} from "../lib/explore.js";
import {
  bookmarkFriend,
  mergedFriendsList,
  relationshipForAccount,
  unbookmarkFriend,
  type FriendBookmark,
} from "../lib/friends.js";
import { formatHandle } from "../lib/handles.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";

function WalletAvatar({
  accountId,
  label,
  avatarUrl,
}: {
  accountId: string;
  label: string;
  avatarUrl: string | null;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    setImageFailed(false);
  }, [avatarUrl]);
  const showImage = Boolean(avatarUrl) && !imageFailed;
  const initial = label.slice(0, 1).toUpperCase();
  if (showImage) {
    return (
      <img
        className="avatar wallet-avatar"
        src={avatarUrl ?? undefined}
        alt=""
        onError={() => setImageFailed(true)}
      />
    );
  }
  return (
    <div className="avatar wallet-avatar" aria-hidden="true">
      {initial || accountId.slice(-1)}
    </div>
  );
}

function WalletCard({
  wallet,
  ownerAccountId,
  busy,
  onBusy,
  onFriendsChanged,
}: {
  wallet: ExploreWalletView;
  ownerAccountId: string;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onFriendsChanged: () => void;
}) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const openProfileCard = useShell((state) => state.openProfileCard);
  const friendRequests = useSession((state) => state.friendRequests);
  const profile = useWalletProfile(wallet.account);
  const [status, setStatus] = useState("");
  const [copied, setCopied] = useState(false);
  const [composingRequest, setComposingRequest] = useState(false);
  // Synchronous in-flight guard: rapid double-clicks land before React re-renders `disabled`.
  const actionInFlight = useRef(false);
  const relationship = relationshipForAccount(ownerAccountId, wallet.account, friendRequests);
  const own = wallet.account === ownerAccountId;
  const view = viewProfile(
    wallet.account,
    profile.data ??
      (wallet.handle || wallet.avatarUrl
        ? {
            accountId: wallet.account,
            displayName: wallet.handle,
            avatarUrl: wallet.avatarUrl,
            bio: null,
            sourceWallet: "Gram directory",
          }
        : null),
  );
  const handle = view.source === "wallet" ? formatHandle(view.displayName) : null;
  const label = handle ?? wallet.account;
  const avatarUrl = view.avatarUrl ?? wallet.avatarUrl;

  async function messageWallet() {
    onBusy(true);
    setStatus("");
    try {
      const lookup = await runtime.chat.lookupWallet(wallet.account);
      if (!lookup.gramDeviceActive) {
        setStatus(lookup.status || `${wallet.account} has no verified Gram device binding.`);
        return;
      }
      const opened = await runtime.chat.openPeer(wallet.account);
      setStatus(opened.status);
      if (opened.topicId) navigate(`/chats/${wallet.account}`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not open that chat.");
    } finally {
      onBusy(false);
    }
  }

  async function copyInvite() {
    const link = `${APP_ORIGIN}/connect`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setStatus("");
    } catch {
      setStatus(link);
    }
  }

  async function handleRemoveFriend() {
    onBusy(true);
    setStatus("");
    try {
      if (runtime.chat.apiConfigured()) {
        await runtime.chat.removeFriend(wallet.account);
      } else {
        unbookmarkFriend(ownerAccountId, wallet.account);
      }
      onFriendsChanged();
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not remove friend.");
    } finally {
      onBusy(false);
    }
  }

  function handleAddFriendClick() {
    if (runtime.chat.apiConfigured()) {
      setStatus("");
      setComposingRequest(true);
      return;
    }
    bookmarkFriend(ownerAccountId, wallet.account);
    onFriendsChanged();
  }

  async function handleSendRequest(introMessage: string) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    onBusy(true);
    setStatus("");
    try {
      await runtime.chat.sendFriendRequest(wallet.account, introMessage);
      setComposingRequest(false);
      setStatus("Request sent.");
      onFriendsChanged();
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not send friend request.");
    } finally {
      actionInFlight.current = false;
      onBusy(false);
    }
  }

  async function handleAcceptIncoming(requestId: string) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    onBusy(true);
    setStatus("");
    try {
      const accepted = await runtime.chat.acceptFriendRequest(requestId);
      onFriendsChanged();
      navigate(`/chats/${accepted.peer}`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not accept request.");
    } finally {
      actionInFlight.current = false;
      onBusy(false);
    }
  }

  async function handleDeclineOrCancel(requestId: string, canceled: boolean) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    onBusy(true);
    setStatus("");
    try {
      await runtime.chat.declineFriendRequest(requestId);
      setStatus(canceled ? "Request canceled." : "Request declined.");
      onFriendsChanged();
    } catch (cause) {
      setStatus(
        cause instanceof Error
          ? cause.message
          : canceled
            ? "Could not cancel request."
            : "Could not decline request.",
      );
    } finally {
      actionInFlight.current = false;
      onBusy(false);
    }
  }

  return (
    <article className="wallet-row" aria-label={`Wallet ${wallet.account}`}>
      <button
        className="profile-open wallet-profile-open"
        type="button"
        aria-label={`Open profile for ${label}`}
        onClick={() => openProfileCard(wallet.account)}
      >
        <WalletAvatar accountId={wallet.account} label={label} avatarUrl={avatarUrl} />
        <div className="wallet-row-id">
          <div className="wallet-row-handle">
            <b>{label}</b>
            {wallet.onGram ? <VerifiedMark tone="gold" /> : null}
          </div>
          {handle ? <small>{wallet.account}</small> : null}
          <small>{wallet.hbar === null ? "Balance unavailable" : `${wallet.hbar} ℏ`}</small>
        </div>
      </button>
      {own ? null : (
        <div className="wallet-row-actions">
          {relationship.kind === "incoming" ? (
            <>
              <button
                className="btn compact"
                type="button"
                disabled={busy}
                onClick={() => void handleAcceptIncoming(relationship.request.id)}
              >
                Accept
              </button>
              <button
                className="ghost compact"
                type="button"
                disabled={busy}
                onClick={() => void handleDeclineOrCancel(relationship.request.id, false)}
              >
                Decline
              </button>
              <Link
                className="ghost compact"
                to={`/chats/request/${relationship.request.id}`}
              >
                View request
              </Link>
            </>
          ) : relationship.kind === "outgoing" ? (
            <>
              <span className="request-status-pill">Request sent</span>
              <button
                className="ghost compact"
                type="button"
                disabled={busy}
                onClick={() => void handleDeclineOrCancel(relationship.request.id, true)}
              >
                Cancel request
              </button>
            </>
          ) : (
            <>
              {wallet.onGram ? (
                <button
                  className="btn compact"
                  type="button"
                  disabled={busy}
                  onClick={() => void messageWallet()}
                >
                  Message
                </button>
              ) : (
                <button className="btn compact" type="button" onClick={() => void copyInvite()}>
                  Invite
                </button>
              )}
              {relationship.kind === "friends" ? (
                <button
                  className="ghost compact"
                  type="button"
                  disabled={busy}
                  aria-pressed={true}
                  aria-label={`Remove ${label} from friends`}
                  onClick={() => void handleRemoveFriend()}
                >
                  Remove friend
                </button>
              ) : (
                <button
                  className="ghost compact"
                  type="button"
                  disabled={busy}
                  aria-pressed={false}
                  aria-label={`Add ${label} as friend`}
                  onClick={handleAddFriendClick}
                >
                  Add Friend
                </button>
              )}
            </>
          )}
        </div>
      )}
      {!own && composingRequest && relationship.kind === "none" ? (
        <FriendRequestInlineForm
          targetLabel={label}
          busy={busy}
          onSubmit={handleSendRequest}
          onCancel={() => setComposingRequest(false)}
        />
      ) : null}
      {copied ? (
        <p className="hint" role="status">
          Copied
        </p>
      ) : null}
      {status ? (
        <p className="hint" role="status">
          {status}
        </p>
      ) : null}
    </article>
  );
}

function FriendRow({
  friend,
  onRemove,
  onMessage,
}: {
  friend: FriendBookmark;
  onRemove: () => void;
  onMessage: () => void;
}) {
  const openProfileCard = useShell((state) => state.openProfileCard);
  const profile = useWalletProfile(friend.accountId);
  const view = viewProfile(friend.accountId, profile.data ?? null);
  const handle = view.source === "wallet" ? formatHandle(view.displayName) : null;
  const label = friend.nickname || handle || friend.accountId;
  return (
    <div className="wallet-row friend-row">
      <button
        className="profile-open wallet-profile-open"
        type="button"
        aria-label={`Open profile for ${label}`}
        onClick={() => openProfileCard(friend.accountId)}
      >
        <WalletAvatar accountId={friend.accountId} label={label} avatarUrl={view.avatarUrl} />
        <div className="wallet-row-id">
          <div className="wallet-row-handle">
            <b>{label}</b>
          </div>
          {label !== friend.accountId ? <small>{friend.accountId}</small> : null}
        </div>
      </button>
      <div className="wallet-row-actions">
        <button className="btn compact" type="button" onClick={onMessage}>
          Message
        </button>
        <button
          className="ghost compact"
          type="button"
          aria-pressed={true}
          aria-label={`Remove ${label} from friends`}
          onClick={onRemove}
        >
          Friends
        </button>
      </div>
    </div>
  );
}

const SEARCH_DEBOUNCE_MS = 200;
const MAX_SUGGESTIONS = 8;
const SUGGESTIONS_ID = "wallet-suggestions";

/** Prefixes of a native 0.0.x ID ("0", "0.", "0.0", "0.0.") while the user is still typing. */
function isPartialAccount(value: string): boolean {
  return /^0$|^0\.$|^0\.0\.?$/.test(value);
}

function matchesQuery(wallet: ExploreWalletView, raw: string): boolean {
  const needle = raw.trim().toLowerCase().replace(/\.hbar$/, "");
  if (!needle) return false;
  if (wallet.account.toLowerCase().includes(needle)) return true;
  const handle = (wallet.handle ?? "").toLowerCase().replace(/\.hbar$/, "");
  return handle.length > 0 && handle.includes(needle);
}

export function NetworkPage() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const friendRequests = useSession((state) => state.friendRequests);
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState<ExploreWalletView[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [friendTick, setFriendTick] = useState(0);
  const searchAbort = useRef<AbortController | null>(null);
  const searchSeq = useRef(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const navigate = useNavigate();

  const friends = session ? mergedFriendsList(session.accountId, friendRequests.friends) : [];
  void friendTick;

  const apiUrl = runtime.apiUrl;

  async function runSearch(raw: string) {
    const trimmed = raw.trim();
    searchAbort.current?.abort();
    const seq = ++searchSeq.current;
    if (!trimmed) {
      setSuggestions([]);
      setSearched(false);
      setSearching(false);
      setMessage("");
      setError(false);
      return;
    }
    const parsed = parseExploreQuery(trimmed);
    if (!parsed.ok && parsed.code === "evm") {
      // 0x EVM addresses are rejected inline without any network request.
      setSuggestions([]);
      setSearched(false);
      setSearching(false);
      setError(true);
      setMessage(parsed.message);
      return;
    }
    if (!parsed.ok && !(isPartialAccount(trimmed) && apiUrl)) {
      setSuggestions([]);
      setSearched(false);
      setSearching(false);
      if (isPartialAccount(trimmed)) {
        setError(false);
        setMessage("");
      } else {
        setError(true);
        setMessage(parsed.message);
      }
      return;
    }

    const controller = new AbortController();
    searchAbort.current = controller;
    const stale = () => controller.signal.aborted || seq !== searchSeq.current;
    setSearching(true);
    setError(false);
    setMessage("");

    const found: ExploreWalletView[] = [];
    const add = (wallet: ExploreWalletView | null) => {
      if (wallet && !found.some((item) => item.account === wallet.account)) found.push(wallet);
    };
    let exactNotFound = false;
    let directoryUnavailable = false;
    let lookupStatus = "";

    try {
      if (apiUrl) {
        const [exact, list] = await Promise.allSettled([
          parsed.ok
            ? fetchExploreWallet({ apiUrl, accountOrHandle: parsed.value, signal: controller.signal })
            : Promise.resolve<ExploreFetchResult<ExploreWalletView>>({ ok: false, unavailable: true }),
          fetchExploreWallets({ apiUrl, filter: "all", q: trimmed, signal: controller.signal }),
        ]);
        if (stale()) return;
        if (exact.status === "fulfilled") {
          if (exact.value.ok) add(exact.value.data);
          else if ("notFound" in exact.value && exact.value.notFound) exactNotFound = true;
          else directoryUnavailable = true;
        } else if (!(exact.reason instanceof DOMException && exact.reason.name === "AbortError")) {
          directoryUnavailable = true;
        }
        if (list.status === "fulfilled") {
          if (list.value.ok) {
            for (const item of list.value.data.items) {
              if (matchesQuery(item, trimmed)) add(item);
            }
          } else {
            directoryUnavailable = true;
          }
        }
        if (found.length === 0 && directoryUnavailable && parsed.ok && parsed.kind === "account") {
          const lookup = await runtime.chat.lookupWallet(parsed.value);
          if (stale()) return;
          add(walletViewFromLookup(lookup));
          lookupStatus = lookup.status;
        }
        if (found.length === 0 && directoryUnavailable && parsed.ok && parsed.kind === "handle") {
          setSuggestions([]);
          setSearched(true);
          setError(true);
          setMessage(HANDLE_SEARCH_NEEDS_API);
          return;
        }
      } else if (parsed.ok && parsed.kind === "account") {
        const lookup = await runtime.chat.lookupWallet(parsed.value);
        if (stale()) return;
        add(walletViewFromLookup(lookup));
        lookupStatus = lookup.status;
      } else {
        setSuggestions([]);
        setSearched(true);
        setError(true);
        setMessage(HANDLE_SEARCH_NEEDS_API);
        return;
      }
      if (stale()) return;
      const next = found.slice(0, MAX_SUGGESTIONS);
      setSuggestions(next);
      setSearched(true);
      if (next.length === 0 && !parsed.ok) {
        setError(false);
        setMessage("");
      } else if (next.length === 0) {
        setError(true);
        setMessage(
          lookupStatus && !exactNotFound ? lookupStatus : `No wallet found for ${trimmed}.`,
        );
      } else if (lookupStatus) {
        setMessage(lookupStatus);
      }
    } catch (cause) {
      if (stale()) return;
      setSuggestions([]);
      setSearched(true);
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not look up that wallet.");
    } finally {
      if (!stale()) setSearching(false);
    }
  }

  // Live type-ahead: debounce ~200ms, cancel stale timers and in-flight requests.
  useEffect(() => {
    if (!session) return;
    const trimmed = query.trim();
    if (!trimmed || /^0x/i.test(trimmed)) {
      void runSearch(trimmed);
      return;
    }
    const timer = window.setTimeout(() => {
      void runSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      searchAbort.current?.abort();
      searchSeq.current += 1;
    };
    // runSearch closes over the latest runtime; re-run only when the query changes.
  }, [query, apiUrl, session]);

  useEffect(() => {
    if (!session || !runtime.chat.apiConfigured()) return;
    void runtime.chat.refreshFriendRequests().catch(() => {});
  }, [runtime.chat, session]);

  useEffect(() => {
    return () => {
      searchAbort.current?.abort();
    };
  }, []);

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to explore wallets</h2>
        <p>Sign in with a Hedera wallet to browse the Gram directory and add Friends.</p>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;

  function refreshFriends() {
    setFriendTick((tick) => tick + 1);
  }

  function clearSearch() {
    searchAbort.current?.abort();
    setQuery("");
    inputRef.current?.focus();
  }

  async function messageFriend(accountId: string) {
    setBusy(true);
    try {
      const lookup = await runtime.chat.lookupWallet(accountId);
      if (!lookup.gramDeviceActive) {
        setError(true);
        setMessage(lookup.status);
        return;
      }
      const opened = await runtime.chat.openPeer(accountId);
      setError(!opened.topicId);
      setMessage(opened.status);
      if (opened.topicId) navigate(`/chats/${accountId}`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not open that chat.");
    } finally {
      setBusy(false);
    }
  }

  const trimmed = query.trim();
  const showSuggestions = trimmed.length > 0 && suggestions.length > 0;

  return (
    <div className="stage-stack network-stack">
      <section className="card stack" role="region" aria-label="Friends">
        <h2>Friends</h2>
        {friends.length === 0 ? <p className="note">No Friends yet.</p> : null}
        {friends.map((friend) => (
          <FriendRow
            key={friend.accountId}
            friend={friend}
            onRemove={() => {
              void (async () => {
                setBusy(true);
                try {
                  if (runtime.chat.apiConfigured()) {
                    await runtime.chat.removeFriend(friend.accountId);
                  } else {
                    unbookmarkFriend(current.accountId, friend.accountId);
                  }
                  refreshFriends();
                } catch (cause) {
                  setError(true);
                  setMessage(cause instanceof Error ? cause.message : "Could not remove friend.");
                } finally {
                  setBusy(false);
                }
              })();
            }}
            onMessage={() => void messageFriend(friend.accountId)}
          />
        ))}
      </section>

      <section className="card stack wallet-discovery" role="region" aria-label="Wallet discovery">
        <h2>Wallet discovery</h2>
        <form
          className="wallet-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            void runSearch(query);
          }}
        >
          <div className="wallet-search-field">
            <svg
              className="wallet-search-icon"
              viewBox="0 0 24 24"
              width="18"
              height="18"
              aria-hidden="true"
              focusable="false"
            >
              <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="2" />
              <path d="m20 20-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <input
              ref={inputRef}
              className="wallet-search-input"
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  clearSearch();
                }
              }}
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              aria-label="Search wallets"
              aria-controls={showSuggestions ? SUGGESTIONS_ID : undefined}
              aria-busy={searching || undefined}
              placeholder="Search wallets by 0.0.x or name.hbar…"
            />
            {query ? (
              <button
                className="wallet-search-clear"
                type="button"
                aria-label="Clear query"
                onClick={clearSearch}
              >
                <span aria-hidden="true">×</span>
              </button>
            ) : null}
          </div>
        </form>
        {!trimmed ? (
          <p className="hint wallet-search-helper">
            {apiUrl
              ? "Suggestions appear as you type a wallet name or 0.0.x account."
              : "Look up a native 0.0.x account as you type. Handle search needs the Gram API."}
          </p>
        ) : null}
        {trimmed && searching ? (
          <p className="hint" role="status">
            Searching…
          </p>
        ) : null}
        {trimmed && message && !searching ? (
          <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
            {message}
          </p>
        ) : null}
        {!trimmed && message ? (
          <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
            {message}
          </p>
        ) : null}
        {showSuggestions ? (
          <div
            className="wallet-suggestions"
            id={SUGGESTIONS_ID}
            role="list"
            aria-label="Wallet suggestions"
          >
            {suggestions.map((wallet) => (
              <div className="wallet-suggestion" role="listitem" key={wallet.account}>
                <WalletCard
                  wallet={wallet}
                  ownerAccountId={current.accountId}
                  busy={busy}
                  onBusy={setBusy}
                  onFriendsChanged={refreshFriends}
                />
              </div>
            ))}
          </div>
        ) : null}
        {trimmed && searched && !searching && suggestions.length === 0 && !message ? (
          <p className="note">No matching wallets.</p>
        ) : null}
      </section>

      <NewGroupChatCard />
    </div>
  );
}
