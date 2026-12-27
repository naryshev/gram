import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { NewGroupChatCard } from "../components/NewGroupChatCard.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { VerifiedMark } from "../components/VerifiedMark.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { APP_ORIGIN } from "../lib/config.js";
import {
  DIRECTORY_NEEDS_API,
  HANDLE_SEARCH_NEEDS_API,
  fetchExploreWallet,
  fetchExploreWallets,
  parseExploreQuery,
  walletViewFromLookup,
  type ExploreWalletView,
} from "../lib/explore.js";
import {
  bookmarkFriend,
  isFriend,
  listFriends,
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
  const profile = useWalletProfile(wallet.account);
  const [status, setStatus] = useState("");
  const [copied, setCopied] = useState(false);
  const friend = isFriend(ownerAccountId, wallet.account);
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

  function toggleFriend() {
    if (friend) unbookmarkFriend(ownerAccountId, wallet.account);
    else bookmarkFriend(ownerAccountId, wallet.account);
    onFriendsChanged();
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
          <button
            className="ghost compact"
            type="button"
            aria-pressed={friend}
            aria-label={friend ? `Remove ${label} from friends` : `Add ${label} as friend`}
            onClick={toggleFriend}
          >
            {friend ? "Friends" : "Add Friend"}
          </button>
        </div>
      )}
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

export function NetworkPage() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ExploreWalletView[]>([]);
  const [searchHit, setSearchHit] = useState<ExploreWalletView | null>(null);
  const [unavailable, setUnavailable] = useState(!runtime.apiUrl);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [friends, setFriends] = useState<FriendBookmark[]>([]);
  const searchAbort = useRef<AbortController | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!session) return;
    setFriends(listFriends(session.accountId));
  }, [session]);

  useEffect(() => {
    if (!session) return;
    if (!runtime.apiUrl) {
      setUnavailable(true);
      setItems([]);
      return;
    }
    const controller = new AbortController();
    void fetchExploreWallets({
      apiUrl: runtime.apiUrl,
      filter: "all",
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setUnavailable(true);
          setItems([]);
          return;
        }
        setUnavailable(false);
        setItems(result.data.items);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setUnavailable(true);
        setItems([]);
        setError(true);
        setMessage(cause instanceof Error ? cause.message : "Could not load the wallet directory.");
      });
    return () => {
      controller.abort();
    };
  }, [runtime.apiUrl, session]);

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
    setFriends(listFriends(current.accountId));
  }

  async function search(raw: string) {
    searchAbort.current?.abort();
    const parsed = parseExploreQuery(raw);
    if (!parsed.ok) {
      setError(true);
      setMessage(parsed.message);
      setSearchHit(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(false);
    setMessage("");
    const controller = new AbortController();
    searchAbort.current = controller;
    try {
      if (runtime.apiUrl) {
        const remote = await fetchExploreWallet({
          apiUrl: runtime.apiUrl,
          accountOrHandle: parsed.value,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (remote.ok) {
          setSearchHit(remote.data);
          setMessage(`Found ${remote.data.account}.`);
          return;
        }
        if ("notFound" in remote && remote.notFound) {
          setSearchHit(null);
          setError(true);
          setMessage(`No wallet found for ${parsed.value}.`);
          return;
        }
      }
      if (parsed.kind === "handle") {
        setSearchHit(null);
        setError(true);
        setMessage(HANDLE_SEARCH_NEEDS_API);
        return;
      }
      const lookup = await runtime.chat.lookupWallet(parsed.value);
      if (controller.signal.aborted) return;
      const view = walletViewFromLookup(lookup);
      setSearchHit(view);
      setError(!lookup.found);
      setMessage(lookup.status);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setSearchHit(null);
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not look up that wallet.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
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

  const visible = searchHit
    ? [searchHit, ...items.filter((item) => item.account !== searchHit.account)]
    : items;

  return (
    <div className="stage-stack">
      <NewGroupChatCard />
      <section className="card stack">
        <h2>Wallet directory</h2>
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void search(query);
          }}
        >
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            aria-label="Search wallets"
            placeholder="0.0.12345 or name.hbar"
          />
          <button className="btn" type="submit" disabled={busy}>
            Search
          </button>
        </form>
        {unavailable ? (
          <p className="hint" role="status">
            {DIRECTORY_NEEDS_API}
          </p>
        ) : null}
        {message ? (
          <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
            {message}
          </p>
        ) : null}
        {visible.length === 0 && !unavailable ? <p className="note">No wallets yet.</p> : null}
        {visible.map((wallet) => (
          <WalletCard
            key={wallet.account}
            wallet={wallet}
            ownerAccountId={current.accountId}
            busy={busy}
            onBusy={setBusy}
            onFriendsChanged={refreshFriends}
          />
        ))}
      </section>

      <section className="card stack" aria-label="Friends">
        <h2>Friends</h2>
        {friends.length === 0 ? <p className="note">No Friends yet.</p> : null}
        {friends.map((friend) => (
          <FriendRow
            key={friend.accountId}
            friend={friend}
            onRemove={() => {
              unbookmarkFriend(current.accountId, friend.accountId);
              refreshFriends();
            }}
            onMessage={() => void messageFriend(friend.accountId)}
          />
        ))}
      </section>
    </div>
  );
}
