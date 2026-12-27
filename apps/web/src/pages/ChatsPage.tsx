import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble, AttachmentPicker } from "../components/AttachmentControls.js";
import { ConversationSidebar } from "../components/ConversationSidebar.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { isSimulatedSession } from "../adapters/simulated-wallet.js";
import { parseAccountId } from "../lib/account.js";
import { formatTinybars, parseHbarToTinybars } from "../lib/hbar.js";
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
  const [balanceTinybars, setBalanceTinybars] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);

  const routeParse = routeAccount ? parseAccountId(routeAccount) : null;
  const peerId = routeAccount ? (routeParse?.ok ? routeParse.accountId : "") : (Object.keys(threads)[0] ?? "");
  const ownProfile = useWalletProfile(session?.accountId);
  const peerProfile = useWalletProfile(session && peerId ? peerId : undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;
  const messages = peerId ? (threads[peerId] ?? []) : [];
  const threadIds = useMemo(() => Object.keys(threads), [threads]);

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
  const simulated = isSimulatedSession(current);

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

  async function sendPay(raw: string) {
    if (!peerId) return;
    const parsed = parseHbarToTinybars(raw);
    if (!parsed.ok) {
      setAccountError(true);
      setAccountMessage(parsed.message);
      return;
    }
    if (balanceTinybars !== null && parsed.tinybars > balanceTinybars) {
      setAccountError(true);
      setAccountMessage("That amount is more than the wallet balance.");
      return;
    }
    setBusy(true);
    try {
      const sent = await runtime.chat.sendHbar(peerId, parsed.tinybars);
      appendMessage(peerId, { from: current.accountId, amount: formatTinybars(sent.tinybars) });
      const account = await runtime.mirror.getAccount(current.accountId);
      setBalanceTinybars(account?.tinybars ?? 0n);
    } catch (cause) {
      setAccountError(true);
      setAccountMessage(cause instanceof Error ? cause.message : "HBAR transfer was not completed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="chat-layout">
      <ConversationSidebar />
      <div className="stack">
      <section className="card stack">
        <h2>New chat by account ID</h2>
        <p>
          The start field accepts only <strong>0.0.&lt;num&gt;</strong>. Gram checks the account on
          the {simulated ? "simulated local ledger" : "mainnet mirror node"}. A wallet username is
          display only and is not an address.
        </p>
        {simulated ? (
          <p className="note">
            This session uses a simulated local ledger. Directory bindings and MLS messages stay
            real, and nothing is submitted to Hedera mainnet. Simulated HBAR payments stay on this
            browser and never produce a live mainnet transaction hash.
          </p>
        ) : null}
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

      {routeAccount && routeParse && !routeParse.ok ? (
        <p className="hint err" role="alert">
          {routeParse.message}
        </p>
      ) : null}

      {peerId && peerView ? (
        <section
          className="pane"
          style={{ ["--accent" as string]: "#ff8f84" }}
          aria-label={`Chat with ${peerView.accountId}`}
        >
          <header>
            <IdentityChip accountId={peerView.accountId} profile={peerProfile.data ?? null} />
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
                      <small>
                        {simulated ? "Simulated HBAR · " : ""}
                        {mine ? "You sent this" : `From ${message.from}`}
                      </small>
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
            <AttachmentPicker
              disabled={busy || !peerId}
              onPicked={async (file) => {
                if (!peerId) return;
                const sent = await runtime.chat.sendAttachment({ kind: "dm", peer: peerId }, file);
                appendMessage(peerId, sent);
              }}
            />
            <div className="pay-row">
              {[1, 5, 25].map((amount) => (
                <button
                  key={amount}
                  type="button"
                  disabled={
                    busy ||
                    (balanceTinybars !== null && BigInt(amount) * 100_000_000n > balanceTinybars)
                  }
                  aria-label={`Send ${amount} HBAR`}
                  onClick={() => void sendPay(String(amount))}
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
                onClick={() => void sendPay(payAmount)}
              >
                {simulated ? "Send simulated HBAR" : "Send HBAR"}
              </button>
            </div>
          </form>
        </section>
      ) : (
        <p className="note">
          {simulated
            ? "Open a simulated 0.0.x account to start a thread on the local ledger."
            : "Open a mainnet 0.0.x account to start a thread. Messages go to HCS and HBAR transfers are signed in your wallet."}
        </p>
      )}
      </div>
    </div>
  );
}
