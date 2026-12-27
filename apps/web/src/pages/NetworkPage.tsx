import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { IdentityChip } from "../components/IdentityChip.js";
import { NewGroupChatCard } from "../components/NewGroupChatCard.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { APP_ORIGIN } from "../lib/config.js";
import {
  DIRECTORY_NEEDS_API,
  HANDLE_SEARCH_NEEDS_API,
  fetchExploreWallet,
  fetchExploreWallets,
  parseCollectionFilter,
  parseExploreQuery,
  walletViewFromLookup,
  type ExploreFilter,
  type ExploreWalletView,
} from "../lib/explore.js";
import {
  bookmarkFriend,
  isFriend,
  listFriends,
  unbookmarkFriend,
  updateFriend,
  type FriendBookmark,
} from "../lib/friends.js";
import { useSession } from "../state/session.js";

const FILTERS: { id: ExploreFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "on_gram", label: "On Gram" },
  { id: "named", label: "Named" },
  { id: "nft_holders", label: "NFT holders" },
];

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
  const profile = useWalletProfile(wallet.account);
  const [nickname, setNickname] = useState("");
  const [note, setNote] = useState("");
  const [status, setStatus] = useState("");
  const [copied, setCopied] = useState(false);
  const friend = isFriend(ownerAccountId, wallet.account);
  const own = wallet.account === ownerAccountId;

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

  return (
    <article className="stack discovery-card" aria-label={`Wallet ${wallet.account}`}>
      <IdentityChip
        accountId={wallet.account}
        profile={
          profile.data ??
          (wallet.handle || wallet.avatarUrl
            ? {
                accountId: wallet.account,
                displayName: wallet.handle,
                avatarUrl: wallet.avatarUrl,
                bio: null,
                sourceWallet: "Gram directory",
              }
            : null)
        }
      />
      {wallet.handle ? <p className="note">Handle {wallet.handle}</p> : null}
      <p className="note">{wallet.hbar === null ? "Balance unavailable" : `${wallet.hbar} ℏ`}</p>
      <p className={wallet.onGram ? "badge" : "note"}>
        {wallet.onGram ? "On Gram" : "Not on Gram yet"}
      </p>
      {wallet.nftTokenIds.length > 0 ? (
        <p className="note">NFT collections {wallet.nftTokenIds.join(", ")}</p>
      ) : null}
      {own ? null : (
        <>
          <label>
            Friend nickname
            <input
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              aria-label={`Friend nickname for ${wallet.account}`}
            />
          </label>
          <label>
            Friend note
            <input
              value={note}
              onChange={(event) => setNote(event.target.value)}
              aria-label={`Friend note for ${wallet.account}`}
            />
          </label>
          <div className="row">
            {friend ? (
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  unbookmarkFriend(ownerAccountId, wallet.account);
                  onFriendsChanged();
                }}
              >
                Unbookmark Friend
              </button>
            ) : (
              <button
                className="ghost"
                type="button"
                onClick={() => {
                  bookmarkFriend(ownerAccountId, wallet.account, { nickname, note });
                  onFriendsChanged();
                }}
              >
                Bookmark Friend
              </button>
            )}
            {wallet.onGram ? (
              <button
                className="btn"
                type="button"
                disabled={busy}
                onClick={() => void messageWallet()}
              >
                Message
              </button>
            ) : (
              <button className="btn" type="button" onClick={() => void copyInvite()}>
                Copy invite link
              </button>
            )}
          </div>
        </>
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
  onChange,
  onRemove,
  onMessage,
}: {
  friend: FriendBookmark;
  onChange: (next: { nickname: string; note: string }) => void;
  onRemove: () => void;
  onMessage: () => void;
}) {
  const [nickname, setNickname] = useState(friend.nickname);
  const [note, setNote] = useState(friend.note);
  return (
    <div className="stack friend-row">
      <strong>{friend.nickname || friend.accountId}</strong>
      <small>Verified account {friend.accountId}</small>
      {friend.note ? <p className="note">{friend.note}</p> : null}
      <label>
        Nickname
        <input
          value={nickname}
          onChange={(event) => setNickname(event.target.value)}
          aria-label={`Nickname for ${friend.accountId}`}
        />
      </label>
      <label>
        Note
        <input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          aria-label={`Note for ${friend.accountId}`}
        />
      </label>
      <div className="row">
        <button className="ghost" type="button" onClick={() => onChange({ nickname, note })}>
          Save Friend
        </button>
        <button className="ghost" type="button" onClick={onRemove}>
          Remove Friend
        </button>
        <button className="btn" type="button" onClick={onMessage}>
          Message
        </button>
      </div>
    </div>
  );
}

export function NetworkPage() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ExploreFilter>("all");
  const [collectionDraft, setCollectionDraft] = useState("");
  const [collection, setCollection] = useState<string | null>(null);
  const [items, setItems] = useState<ExploreWalletView[]>([]);
  const [searchHit, setSearchHit] = useState<ExploreWalletView | null>(null);
  const [unavailable, setUnavailable] = useState(!runtime.apiUrl);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [friends, setFriends] = useState<FriendBookmark[]>([]);
  const searchAbort = useRef<AbortController | null>(null);
  const navigate = useNavigate();

  const collectionError = useMemo(() => {
    if (filter !== "nft_holders") return null;
    const parsed = parseCollectionFilter(collectionDraft);
    return parsed.ok ? null : parsed.message;
  }, [collectionDraft, filter]);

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
    if (collectionError) return;
    const controller = new AbortController();
    void fetchExploreWallets({
      apiUrl: runtime.apiUrl,
      filter,
      tokenId: filter === "nft_holders" ? collection : null,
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
  }, [collection, collectionError, filter, runtime.apiUrl, session]);

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to explore wallets</h2>
        <p>Sign in with a Hedera wallet to browse the Gram directory and bookmark Friends.</p>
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
        <p>
          Search native <strong>0.0.&lt;num&gt;</strong> IDs or <strong>.hbar</strong> handles. A{" "}
          <strong>0x</strong> EVM address is rejected. Directory names and pictures stay
          display-only beside the verified account ID.
        </p>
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
        <div className="row filter-chips" role="group" aria-label="Wallet filters">
          {FILTERS.map((item) => (
            <button
              key={item.id}
              className="ghost chip"
              type="button"
              aria-pressed={filter === item.id}
              onClick={() => {
                setFilter(item.id);
                setSearchHit(null);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        {filter === "nft_holders" ? (
          <label>
            NFT collection ID
            <input
              value={collectionDraft}
              onChange={(event) => {
                const next = event.target.value;
                setCollectionDraft(next);
                const parsed = parseCollectionFilter(next);
                if (!parsed.ok) {
                  setError(true);
                  setMessage(parsed.message);
                  setCollection(null);
                  return;
                }
                setError(false);
                setCollection(parsed.accountId);
              }}
              aria-label="NFT collection ID"
              placeholder="0.0.12345"
            />
          </label>
        ) : null}
        {unavailable ? (
          <p className="hint" role="status">
            {DIRECTORY_NEEDS_API}
          </p>
        ) : null}
        {collectionError || message ? (
          <p
            className={error || collectionError ? "hint err" : "hint"}
            role={error || collectionError ? "alert" : "status"}
          >
            {collectionError ?? message}
          </p>
        ) : null}
        {visible.length === 0 && !unavailable ? (
          <p className="note">No wallets match this filter.</p>
        ) : null}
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
        {friends.length === 0 ? <p className="note">No Friend bookmarks yet.</p> : null}
        {friends.map((friend) => (
          <FriendRow
            key={friend.accountId}
            friend={friend}
            onChange={(next) => {
              updateFriend(current.accountId, friend.accountId, next);
              refreshFriends();
            }}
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
