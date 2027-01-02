import { useBlocks } from "../lib/blocks-store.js";
import { useEffect, useRef, useState } from "react";
import { NavLink, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { EVM_ACCOUNT_MESSAGE } from "../lib/account.js";
import {
  fetchExploreWallet,
  fetchExploreWallets,
  parseExploreQuery,
  walletViewFromLookup,
  type ExploreWalletView,
} from "../lib/explore.js";
import { formatHandle } from "../lib/handles.js";
import { isPhantomSelfGroup } from "../lib/groups.js";
import { openOrStartDm } from "../lib/pending-dms-store.js";
import { viewProfile } from "../lib/profile.js";
import {
  SEARCH_DEBOUNCE_MS,
  SEARCH_EMPTY_COPY,
  searchChannels,
  searchChats,
  searchMessages,
  type ChatHit,
} from "../lib/sidebar-search.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { VerifiedMark } from "./VerifiedMark.js";

function SearchWalletAvatar({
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
  if (avatarUrl && !imageFailed) {
    return (
      <img
        className="avatar thread-avatar"
        src={avatarUrl}
        alt=""
        onError={() => setImageFailed(true)}
      />
    );
  }
  return (
    <span className="avatar thread-avatar" aria-hidden="true">
      {label.slice(0, 1).toUpperCase() || accountId.slice(-1)}
    </span>
  );
}

export function SearchWalletRow({ wallet }: { wallet: ExploreWalletView }) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(wallet.account);
  const openProfileCard = useShell((state) => state.openProfileCard);
  const [opening, setOpening] = useState(false);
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
  const handle = view.source === "wallet" ? formatHandle(view.displayName) : wallet.handle;
  const label = handle ? formatHandle(handle) : wallet.account;
  const avatarUrl = view.avatarUrl ?? wallet.avatarUrl;
  return (
    <div className="search-wallet-row">
      <button
        className="profile-open search-wallet-id"
        type="button"
        aria-label={`Open profile for ${label}`}
        onClick={() => openProfileCard(wallet.account)}
      >
        <SearchWalletAvatar accountId={wallet.account} label={label} avatarUrl={avatarUrl} />
        <span className="thread-row-copy">
          <span className="thread-row-title">
            <b>{label}</b>
            {wallet.onGram ? <VerifiedMark tone="gold" /> : null}
          </span>
          <small>{wallet.account}</small>
        </span>
      </button>
      {session && wallet.account !== session.accountId ? (
        <button
          className="ghost compact search-wallet-message"
          type="button"
          disabled={opening}
          aria-label={`Message ${label}`}
          onClick={() => {
            void (async () => {
              setOpening(true);
              try {
                const opened = await openOrStartDm(runtime.chat, session.accountId, wallet.account);
                if (opened.ok) navigate(`/chats/${opened.accountId}`);
              } finally {
                setOpening(false);
              }
            })();
          }}
        >
          Message
        </button>
      ) : null}
    </div>
  );
}

function SearchChatRow({ chat }: { chat: ChatHit }) {
  const profile = useWalletProfile(chat.accountId);
  const view = chat.accountId ? viewProfile(chat.accountId, profile.data ?? null) : null;
  const label =
    chat.label === "You" || !view || view.source !== "wallet"
      ? chat.label
      : formatHandle(view.displayName);
  return (
    <NavLink className="thread-row" to={chat.href} aria-label={chat.label}>
      <SearchWalletAvatar
        accountId={chat.accountId ?? chat.id}
        label={chat.label}
        avatarUrl={view?.avatarUrl ?? null}
      />
      <span className="thread-row-copy">
        <b>{label}</b>
        <small>{chat.preview}</small>
      </span>
    </NavLink>
  );
}

export function SidebarSearchResults({ query }: { query: string }) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const threadActivity = useSession((state) => state.threadActivity);
  const profiles = useSession((state) => state.profiles);
  const blocks = useBlocks();
  const [wallets, setWallets] = useState<ExploreWalletView[]>([]);
  const [walletError, setWalletError] = useState("");
  const [walletLoading, setWalletLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const needle = query.trim();
    abortRef.current?.abort();
    setWallets([]);
    setWalletError("");
    if (!needle || !session) {
      setWalletLoading(false);
      return;
    }
    if (/^0x/i.test(needle)) {
      setWalletError(EVM_ACCOUNT_MESSAGE);
      setWalletLoading(false);
      return;
    }
    setWalletLoading(true);
    const timer = window.setTimeout(() => {
      const controller = new AbortController();
      abortRef.current = controller;
      void (async () => {
        const found: ExploreWalletView[] = [];
        try {
          if (runtime.apiUrl) {
            const parsed = parseExploreQuery(needle);
            if (parsed.ok) {
              const exact = await fetchExploreWallet({
                apiUrl: runtime.apiUrl,
                accountOrHandle: parsed.value,
                signal: controller.signal,
              });
              if (controller.signal.aborted) return;
              if (exact.ok) found.push(exact.data);
            }
            const listed = await fetchExploreWallets({
              apiUrl: runtime.apiUrl,
              q: needle,
              signal: controller.signal,
            });
            if (controller.signal.aborted) return;
            if (listed.ok) {
              for (const item of listed.data.items) {
                if (!found.some((row) => row.account === item.account)) found.push(item);
              }
            }
          } else {
            const parsed = parseExploreQuery(needle);
            if (parsed.ok && parsed.kind === "account") {
              const lookup = await runtime.chat.lookupWallet(parsed.value);
              if (controller.signal.aborted) return;
              const view = walletViewFromLookup(lookup);
              if (view) found.push(view);
            }
          }
          if (!controller.signal.aborted) {
            setWallets(found);
            setWalletLoading(false);
          }
        } catch (cause) {
          if (controller.signal.aborted) return;
          setWalletLoading(false);
          setWalletError(cause instanceof Error ? cause.message : "Could not search wallets.");
        }
      })();
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
    };
  }, [query, runtime.apiUrl, runtime.chat, session]);

  if (!session) return null;

  const groups = runtime.chat
    .listGroups()
    .filter((group) => !isPhantomSelfGroup(group, session.accountId));
  const servers = runtime.chat.listServers();
  const dmIds = Object.keys(threads).filter(
    (id) => !id.startsWith("group:") && id !== session.accountId,
  );
  const channels = searchChannels(query, groups, servers);
  const blocked = blocks.enabled ? blocks.blocked : new Set<string>();
  const chats = searchChats(
    query,
    session.accountId,
    dmIds.filter((id) => !blocked.has(id)),
    profiles,
    threads,
    threadActivity,
  );
  const searchThreads =
    blocked.size === 0
      ? threads
      : Object.fromEntries(
          Object.entries(threads)
            .filter(([key]) => key.startsWith("group:") || !blocked.has(key))
            .map(([key, rows]) => [
              key,
              key.startsWith("group:") ? rows.filter((row) => row.from === session.accountId || !blocked.has(row.from)) : rows,
            ]),
        );
  const messages = searchMessages(query, session.accountId, searchThreads, groups, profiles);
  const empty =
    !walletLoading &&
    !walletError &&
    channels.length === 0 &&
    chats.length === 0 &&
    wallets.length === 0 &&
    messages.length === 0;

  return (
    <div className="sidebar-scroll search-results">
        <div className="chats-card chats-search-card">
        {walletError ? (
          <p className="hint err" role="alert">
            {walletError}
          </p>
        ) : null}
        {channels.length > 0 ? (
          <section className="search-section" aria-label="CHANNELS">
            <h2 className="search-section-title">CHANNELS</h2>
            {channels.map((channel) => (
              <NavLink
                key={channel.id}
                className="thread-row"
                to={channel.href}
                aria-label={channel.name}
              >
                <span className="avatar thread-avatar" aria-hidden="true">
                  {channel.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="thread-row-copy">
                  <b>{channel.name}</b>
                  <small>{channel.preview}</small>
                </span>
              </NavLink>
            ))}
          </section>
        ) : null}
        {chats.length > 0 ? (
          <section className="search-section" aria-label="CHATS">
            <h2 className="search-section-title">CHATS</h2>
            {chats.map((chat) => (
              <SearchChatRow key={chat.id} chat={chat} />
            ))}
          </section>
        ) : null}
        {wallets.length > 0 ? (
          <section className="search-section" aria-label="WALLETS">
            <h2 className="search-section-title">WALLETS</h2>
            {wallets.map((wallet) => (
              <SearchWalletRow key={wallet.account} wallet={wallet} />
            ))}
          </section>
        ) : null}
        {messages.length > 0 ? (
          <section className="search-section" aria-label="MESSAGES">
            <h2 className="search-section-title">MESSAGES</h2>
            {messages.map((hit, index) => (
              <NavLink
                key={`${hit.threadId}-${index}`}
                className="thread-row"
                to={hit.href}
                aria-label={`${hit.title}: ${hit.snippet}`}
              >
                <span className="thread-row-copy">
                  <b>{hit.title}</b>
                  <small>{hit.snippet}</small>
                </span>
              </NavLink>
            ))}
          </section>
        ) : null}
      {empty ? <p className="note">{SEARCH_EMPTY_COPY}</p> : null}
      </div>
    </div>
  );
}
