import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { ConversationSidebar } from "../components/ConversationSidebar.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import {
  bookmarkFriend,
  isFriend,
  listFriends,
  unbookmarkFriend,
  updateFriend,
  type FriendBookmark,
} from "../lib/friends.js";
import { formatTinybars, parseHbarToTinybars } from "../lib/hbar.js";
import { viewProfile } from "../lib/profile.js";
import type { WalletLookup } from "../lib/chat-service.js";
import { useSession } from "../state/session.js";

export function ChatsPage() {
  const { accountId: routeAccount } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const openThread = useSession((state) => state.openThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const setThread = useSession((state) => state.setThread);
  const [draftAccount, setDraftAccount] = useState("");
  const [accountMessage, setAccountMessage] = useState("");
  const [accountError, setAccountError] = useState(false);
  const [lookup, setLookup] = useState<WalletLookup | null>(null);
  const [nickname, setNickname] = useState("");
  const [note, setNote] = useState("");
  const [friends, setFriends] = useState<FriendBookmark[]>([]);
  const [balanceTinybars, setBalanceTinybars] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);

  const routeParse = routeAccount ? parseAccountId(routeAccount) : null;
  const peerId = routeAccount
    ? routeParse?.ok
      ? routeParse.accountId
      : ""
    : (session?.accountId ?? "");
  const peerProfile = useWalletProfile(session && peerId ? peerId : undefined);
  const lookupProfile = useWalletProfile(lookup?.found ? lookup.accountId : undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;
  const messages = peerId ? (threads[peerId] ?? []) : [];
  const selfChat = Boolean(session && peerId === session.accountId);
  const threadIds = useMemo(() => Object.keys(threads), [threads]);

  useEffect(() => {
    if (!session) return;
    setFriends(listFriends(session.accountId));
  }, [session]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void runtime.mirror.getAccount(session.accountId).then((account) => {
      if (!cancelled) setBalanceTinybars(account?.tinybars ?? 0n);
    });
    return () => {
      cancelled = true;
    };
  }, [runtime.mirror, session]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void runtime.chat.openSelf().then((opened) => {
      if (cancelled || !opened.topicId) return;
      openThread(session.accountId);
      if (!routeAccount) navigate(`/chats/${session.accountId}`, { replace: true });
    });
    return () => {
      cancelled = true;
    };
  }, [navigate, openThread, routeAccount, runtime.chat, session]);

  useEffect(() => {
    if (!session || !peerId) return;
    let cancelled = false;
    const tick = async () => {
      await runtime.chat.pollInbox();
      const loaded = await runtime.chat.loadThread(peerId);
      if (cancelled) return;
      if (peerId === session.accountId) {
        setThread(peerId, loaded);
        return;
      }
      if (loaded.length > 0) {
        const local = useSession.getState().threads[peerId] ?? [];
        const merged = [...local];
        for (const bubble of loaded) {
          const exists = merged.some(
            (item) =>
              item.consensusTimestamp &&
              bubble.consensusTimestamp &&
              item.consensusTimestamp === bubble.consensusTimestamp,
          );
          if (!exists) merged.push(bubble);
        }
        setThread(peerId, merged);
      }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 4000);
    const unsubscribe = runtime.chat.onRealtime(() => {
      void tick();
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsubscribe();
    };
  }, [peerId, runtime.chat, session, setThread]);

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open chats</h2>
        <p>Connect a Hedera wallet, then start a thread with a native 0.0.x account.</p>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;

  async function discoverAccount(raw: string) {
    const parsed = parseAccountId(raw);
    if (!parsed.ok) {
      setAccountError(true);
      setAccountMessage(parsed.message);
      setLookup(null);
      return;
    }
    setBusy(true);
    try {
      const result = await runtime.chat.lookupWallet(parsed.accountId);
      setLookup(result);
      setAccountError(!result.found);
      setAccountMessage(result.status);
      setNickname("");
      setNote("");
    } catch (cause) {
      setAccountError(true);
      setLookup(null);
      setAccountMessage(cause instanceof Error ? cause.message : "Could not look up that account.");
    } finally {
      setBusy(false);
    }
  }

  async function openAccount(raw: string) {
    const parsed = parseAccountId(raw);
    if (!parsed.ok) {
      setAccountError(true);
      setAccountMessage(parsed.message);
      return;
    }
    setBusy(true);
    try {
      const opened =
        parsed.accountId === current.accountId
          ? await runtime.chat.openSelf()
          : await runtime.chat.openPeer(parsed.accountId);
      setAccountError(!opened.topicId);
      setAccountMessage(opened.status);
      if (opened.topicId) {
        openThread(parsed.accountId);
        setDraftAccount("");
        navigate(`/chats/${parsed.accountId}`);
      }
    } catch (cause) {
      setAccountError(true);
      setAccountMessage(cause instanceof Error ? cause.message : "Could not open that account.");
    } finally {
      setBusy(false);
    }
  }

  async function sendText(text: string) {
    const target = peerId;
    if (!target) return;
    await runtime.chat.sendText(target, text);
    if (target === current.accountId) {
      setThread(target, await runtime.chat.loadThread(target));
      return;
    }
    appendMessage(target, { from: current.accountId, text });
  }

  async function sendPay(raw: string, target = peerId) {
    if (!target) return;
    const parsed = parseHbarToTinybars(raw);
    if (!parsed.ok) throw new Error(parsed.message);
    if (balanceTinybars !== null && parsed.tinybars > balanceTinybars) {
      throw new Error("That amount is more than the wallet balance.");
    }
    const sent = await runtime.chat.sendHbar(target, parsed.tinybars);
    appendMessage(target, { from: current.accountId, amount: formatTinybars(sent.tinybars) });
    const account = await runtime.mirror.getAccount(current.accountId);
    setBalanceTinybars(account?.tinybars ?? 0n);
  }

  function refreshFriends() {
    setFriends(listFriends(current.accountId));
  }

  return (
    <div className="chat-layout">
      <ConversationSidebar />
      <div className="stack">
        {runtime.chat.relayNotice() ? (
          <p className="hint" role="status">
            {runtime.chat.relayNotice()}
          </p>
        ) : null}
        <section className="card stack">
          <h2>Wallet Discovery</h2>
          <p>
            Look up any native <strong>0.0.&lt;num&gt;</strong> Hedera wallet. Gram checks mainnet
            status, display-only wallet profile metadata, and whether an active Gram device is bound.
            A <strong>0x</strong> EVM address is rejected.
          </p>
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              void discoverAccount(draftAccount);
            }}
          >
            <input
              value={draftAccount}
              onChange={(event) => setDraftAccount(event.target.value)}
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              aria-label="Hedera account ID"
              placeholder="0.0.12345"
            />
            <button className="btn" type="submit" disabled={busy}>
              Look up
            </button>
          </form>
          <p className={accountError ? "hint err" : "hint"} role={accountError ? "alert" : "status"}>
            {accountMessage}
          </p>
          {lookup?.found ? (
            <div className="stack discovery-card">
              <IdentityChip accountId={lookup.accountId} profile={lookupProfile.data ?? null} />
              <p className="note">
                Hedera status: {lookup.keyType ?? "unknown"} · {lookup.hbar ?? "0"} ℏ
              </p>
              <p className={lookup.gramDeviceActive ? "badge" : "note"}>
                {lookup.gramDeviceActive ? "Active Gram device" : "No active Gram device"}
              </p>
              {lookup.accountId !== current.accountId ? (
                <>
                  <label>
                    Friend nickname
                    <input
                      value={nickname}
                      onChange={(event) => setNickname(event.target.value)}
                      aria-label="Friend nickname"
                    />
                  </label>
                  <label>
                    Friend note
                    <input
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      aria-label="Friend note"
                    />
                  </label>
                  <div className="row">
                    {isFriend(current.accountId, lookup.accountId) ? (
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => {
                          unbookmarkFriend(current.accountId, lookup.accountId);
                          refreshFriends();
                        }}
                      >
                        Unbookmark Friend
                      </button>
                    ) : (
                      <button
                        className="ghost"
                        type="button"
                        onClick={() => {
                          bookmarkFriend(current.accountId, lookup.accountId, { nickname, note });
                          refreshFriends();
                        }}
                      >
                        Bookmark Friend
                      </button>
                    )}
                    <button
                      className="btn"
                      type="button"
                      disabled={busy}
                      onClick={() => void openAccount(lookup.accountId)}
                    >
                      Open chat
                    </button>
                  </div>
                </>
              ) : (
                <button className="btn" type="button" onClick={() => void openAccount(lookup.accountId)}>
                  Open Saved Notes
                </button>
              )}
            </div>
          ) : null}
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
              onOpen={() => void openAccount(friend.accountId)}
            />
          ))}
        </section>

        <div className="threads" aria-label="Open threads">
          {threadIds.map((id) => (
            <button
              key={id}
              className="thread"
              type="button"
              aria-pressed={id === peerId}
              onClick={() => navigate(`/chats/${id}`)}
            >
              {id === current.accountId ? `You (${id})` : id}
            </button>
          ))}
        </div>

        {routeAccount && routeParse && !routeParse.ok ? (
          <p className="hint err" role="alert">
            {routeParse.message}
          </p>
        ) : null}

        {peerId && peerView ? (
          <section
            className="pane"
            style={{ ["--accent" as string]: "#ff8f84" }}
            aria-label={selfChat ? `Saved Notes for ${current.accountId}` : `Chat with ${peerView.accountId}`}
          >
            <header>
              {selfChat ? (
                <div>
                  <strong>You ({current.accountId})</strong>
                  <p className="note">Saved Notes</p>
                </div>
              ) : (
                <IdentityChip accountId={peerView.accountId} profile={peerProfile.data ?? null} />
              )}
              <div className="balance">
                {balanceTinybars === null ? "…" : `${formatTinybars(balanceTinybars)} ℏ`}
              </div>
            </header>
            <div className="log" role="log" tabIndex={0} aria-label="Messages">
              {messages.map((message, index) => {
                const mine = message.from === current.accountId;
                if (message.attachment) {
                  return (
                    <AttachmentBubble
                      key={`${message.from}-${index}`}
                      message={message}
                      mine={mine}
                    />
                  );
                }
                return (
                  <div
                    key={`${message.from}-${index}`}
                    className={`bubble${mine ? " me" : ""}${message.amount ? " pay" : ""}`}
                  >
                    {message.amount ? (
                      <>
                        {message.amount} ℏ
                        <small>{mine ? "You sent this" : `From ${message.from}`}</small>
                      </>
                    ) : (
                      message.text
                    )}
                  </div>
                );
              })}
            </div>
            <MessageComposer
              key={peerId}
              conversationId={peerId}
              placeholder={selfChat ? "Write a saved note" : `Message ${peerView.accountId}`}
              inputAriaLabel="Message"
              disabled={busy || !peerId}
              allowPayment={!selfChat}
              balanceTinybars={balanceTinybars}
              onSendText={sendText}
              onSendAttachment={async (file, onProgress) => {
                const target = peerId;
                if (!target) return;
                const sent = await runtime.chat.sendAttachment({ kind: "dm", peer: target }, file, onProgress);
                appendMessage(target, sent);
              }}
              onSendPayment={
                selfChat
                  ? undefined
                  : async (raw) => {
                      const target = peerId;
                      if (!target) return;
                      await sendPay(raw, target);
                    }
              }
            />
          </section>
        ) : (
          <p className="note">
            Open Saved Notes or look up a mainnet 0.0.x account to start a thread. Messages go
            through the zero-fee relay when it is configured. HBAR transfers are signed in your
            wallet only when you use the payment stepper.
          </p>
        )}
      </div>
    </div>
  );
}

function FriendRow({
  friend,
  onChange,
  onRemove,
  onOpen,
}: {
  friend: FriendBookmark;
  onChange: (next: { nickname: string; note: string }) => void;
  onRemove: () => void;
  onOpen: () => void;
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
        <button className="btn" type="button" onClick={onOpen}>
          Message
        </button>
      </div>
    </div>
  );
}
