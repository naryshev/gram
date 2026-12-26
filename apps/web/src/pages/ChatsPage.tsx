import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { viewProfile } from "../lib/profile.js";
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
  const [draft, setDraft] = useState("");
  const [payAmount, setPayAmount] = useState("1");
  const [balance, setBalance] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const peerId = routeAccount ?? Object.keys(threads)[0] ?? "";
  const ownProfile = useWalletProfile(session?.accountId);
  const peerProfile = useWalletProfile(session && peerId ? peerId : undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;
  const messages = peerId ? (threads[peerId] ?? []) : [];
  const threadIds = useMemo(() => Object.keys(threads), [threads]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void runtime.mirror.getAccount(session.accountId).then((account) => {
      if (!cancelled) setBalance(account?.hbar ?? 0);
    });
    return () => {
      cancelled = true;
    };
  }, [runtime.mirror, session]);

  useEffect(() => {
    if (!session || !peerId) return;
    let cancelled = false;
    const tick = async () => {
      await runtime.chat.pollInbox();
      const loaded = await runtime.chat.loadThread(peerId);
      if (!cancelled && loaded.length > 0) {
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
    return () => {
      cancelled = true;
      window.clearInterval(timer);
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

  async function openAccount(raw: string) {
    const parsed = parseAccountId(raw);
    if (!parsed.ok) {
      setAccountError(true);
      setAccountMessage(parsed.message);
      return;
    }
    if (parsed.accountId === current.accountId) {
      setAccountError(true);
      setAccountMessage("Enter a different 0.0.x account to start a chat.");
      return;
    }
    setBusy(true);
    try {
      const opened = await runtime.chat.openPeer(parsed.accountId);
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

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !peerId) return;
    setBusy(true);
    try {
      await runtime.chat.sendText(peerId, text);
      appendMessage(peerId, { from: current.accountId, text });
      setDraft("");
    } catch (cause) {
      setAccountError(true);
      setAccountMessage(cause instanceof Error ? cause.message : "Message was not submitted.");
    } finally {
      setBusy(false);
    }
  }

  async function sendPay(amount: number) {
    if (!peerId) return;
    setBusy(true);
    try {
      await runtime.chat.sendHbar(peerId, amount);
      appendMessage(peerId, { from: current.accountId, amount });
      const account = await runtime.mirror.getAccount(current.accountId);
      setBalance(account?.hbar ?? 0);
    } catch (cause) {
      setAccountError(true);
      setAccountMessage(cause instanceof Error ? cause.message : "HBAR transfer was not completed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="card stack">
        <h2>New chat by account ID</h2>
        <p>
          The start field accepts only <strong>0.0.&lt;num&gt;</strong>. Gram checks the account on
          the mainnet mirror node. A wallet username is display only and is not an address.
        </p>
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void openAccount(draftAccount);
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
            Open chat
          </button>
        </form>
        <p className={accountError ? "hint err" : "hint"} role={accountError ? "alert" : "status"}>
          {accountMessage}
        </p>
        <div className="threads" aria-label="Open threads">
          {threadIds.map((id) => (
            <button
              key={id}
              className="thread"
              type="button"
              aria-pressed={id === peerId}
              onClick={() => navigate(`/chats/${id}`)}
            >
              {id}
            </button>
          ))}
        </div>
        <IdentityChip accountId={current.accountId} profile={ownProfile.data ?? null} />
      </section>

      {peerId && peerView ? (
        <section
          className="pane"
          style={{ ["--accent" as string]: "#ff8f84" }}
          aria-label={`Chat with ${peerView.accountId}`}
        >
          <header>
            <IdentityChip accountId={peerView.accountId} profile={peerProfile.data ?? null} />
            <div className="balance">{balance === null ? "…" : `${balance} ℏ`}</div>
          </header>
          <div className="log" role="log" tabIndex={0} aria-label="Messages">
            {messages.map((message, index) => {
              const mine = message.from === current.accountId;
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
          <form onSubmit={(event) => void sendText(event)}>
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              maxLength={280}
              autoComplete="off"
              aria-label="Message"
              placeholder={`Message ${peerView.accountId}`}
            />
            <button type="submit" disabled={busy}>
              Send
            </button>
            <div className="pay-row">
              {[1, 5, 25].map((amount) => (
                <button
                  key={amount}
                  type="button"
                  disabled={busy || (balance !== null && amount > balance)}
                  aria-label={`Send ${amount} HBAR`}
                  onClick={() => void sendPay(amount)}
                >
                  {amount} ℏ
                </button>
              ))}
              <input
                value={payAmount}
                onChange={(event) => setPayAmount(event.target.value)}
                aria-label="Custom HBAR amount"
                inputMode="decimal"
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void sendPay(Number(payAmount))}
              >
                Send HBAR
              </button>
            </div>
          </form>
        </section>
      ) : (
        <p className="note">
          Open a mainnet 0.0.x account to start a thread. Messages go to HCS and HBAR transfers are
          signed in your wallet.
        </p>
      )}
    </>
  );
}
