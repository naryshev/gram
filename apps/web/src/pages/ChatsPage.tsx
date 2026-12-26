import { useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { DEMO_PEER_ACCOUNT_ID } from "../adapters/demo-wallet.js";
import { IdentityChip } from "../components/IdentityChip.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";

const SEED = [
  { from: "0.0.99120481", text: "Lunch was great. What do I owe you?" },
  { from: "0.0.99347715", text: "25 covers it" },
  { from: "0.0.99120481", amount: 25 },
  { from: "0.0.99347715", text: "Got it, thanks!" },
];

export function ChatsPage() {
  const { accountId: routeAccount } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const balances = useSession((state) => state.balances);
  const openThread = useSession((state) => state.openThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const setBalance = useSession((state) => state.setBalance);
  const [draftAccount, setDraftAccount] = useState("");
  const [accountMessage, setAccountMessage] = useState("");
  const [accountError, setAccountError] = useState(false);
  const [draft, setDraft] = useState("");

  const peerId = routeAccount ?? Object.keys(threads)[0] ?? "";
  const ownProfile = useWalletProfile(session?.accountId);
  const peerProfile = useWalletProfile(peerId || undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;

  const messages = peerId ? (threads[peerId] ?? []) : [];
  const ownBalance = session ? (balances[session.accountId] ?? 80) : 0;

  const threadIds = useMemo(() => Object.keys(threads), [threads]);

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open chats</h2>
        <p>Start a thread with a native 0.0.x account after you connect a wallet or demo mode.</p>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;

  function openAccount(raw: string) {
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
    const seed =
      parsed.accountId === DEMO_PEER_ACCOUNT_ID && current.accountId === "0.0.99120481" ? SEED : [];
    openThread(parsed.accountId, seed);
    setAccountError(false);
    setAccountMessage(`Opened a thread with ${parsed.accountId}.`);
    setDraftAccount("");
    navigate(`/chats/${parsed.accountId}`);
  }

  function onOpen(event: FormEvent) {
    event.preventDefault();
    openAccount(draftAccount);
  }

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !peerId) return;
    const topic = await runtime.ledger.createTopic({ memo: "gram/1 conv" });
    await runtime.ledger.submit(topic, new TextEncoder().encode(text));
    appendMessage(peerId, { from: current.accountId, text });
    setDraft("");
  }

  function sendPay(amount: number) {
    if (!peerId || amount > ownBalance) return;
    setBalance(current.accountId, ownBalance - amount);
    setBalance(peerId, (balances[peerId] ?? 80) + amount);
    appendMessage(peerId, { from: current.accountId, amount });
  }

  return (
    <>
      <section className="card stack">
        <h2>New chat by account ID</h2>
        <p>
          The start field accepts only <strong>0.0.&lt;num&gt;</strong>. A wallet username is display
          only and is not an address.
        </p>
        <form className="row" onSubmit={onOpen}>
          <input
            value={draftAccount}
            onChange={(event) => setDraftAccount(event.target.value)}
            inputMode="text"
            autoComplete="off"
            spellCheck={false}
            aria-label="Hedera account ID"
            placeholder="0.0.12345"
          />
          <button className="btn" type="submit">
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
            <div className="balance">{ownBalance} ℏ</div>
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
            <button type="submit">Send</button>
            <div className="pay-row">
              {[5, 25, 100].map((amount) => (
                <button
                  key={amount}
                  type="button"
                  disabled={amount > ownBalance}
                  aria-label={`Send ${amount} HBAR`}
                  onClick={() => sendPay(amount)}
                >
                  {amount} ℏ
                </button>
              ))}
            </div>
          </form>
        </section>
      ) : (
        <p className="note">Open a 0.0.x account to start a sample thread. Demo messages stay local.</p>
      )}
    </>
  );
}
