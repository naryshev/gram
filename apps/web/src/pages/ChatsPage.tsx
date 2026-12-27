import { MAX_GROUP_ACCOUNTS } from "@gram/protocol";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { ThreadHeader } from "../components/ThreadHeader.js";
import { paymentReceiptCopy } from "../components/ThreadInspector.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { parseMemberAccounts } from "../lib/groups.js";
import { formatHandle } from "../lib/handles.js";
import { formatTinybars, parseHbarToTinybars } from "../lib/hbar.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";

export function ChatsPage() {
  const { accountId: routeAccount } = useParams();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const openThread = useSession((state) => state.openThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const setThread = useSession((state) => state.setThread);
  const [groupName, setGroupName] = useState("");
  const [memberDraft, setMemberDraft] = useState("");
  const [groupMessage, setGroupMessage] = useState("");
  const [groupError, setGroupError] = useState(false);
  const [balanceTinybars, setBalanceTinybars] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const threadQuery = useShell((state) => state.threadQuery);

  const routeParse = routeAccount ? parseAccountId(routeAccount) : null;
  const peerId = routeAccount
    ? routeParse?.ok
      ? routeParse.accountId
      : ""
    : (session?.accountId ?? "");
  const peerProfile = useWalletProfile(session && peerId ? peerId : undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;
  const messages = peerId ? (threads[peerId] ?? []) : [];
  const visibleMessages = useMemo(() => {
    const needle = threadQuery.trim().toLowerCase();
    if (!needle) return messages;
    return messages.filter((message) =>
      `${message.text ?? ""} ${message.amount ?? ""} ${message.attachment?.name ?? ""}`
        .toLowerCase()
        .includes(needle),
    );
  }, [messages, threadQuery]);
  const selfChat = Boolean(session && peerId === session.accountId);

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
        <p>Connect a Hedera wallet, then open Saved Notes, DMs, and group chats from Home.</p>
        <Link className="btn" to="/connect">
          Connect a wallet
        </Link>
      </section>
    );
  }

  const current = session;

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

  async function createGroup(event: FormEvent) {
    event.preventDefault();
    const members = memberDraft.split(/[\s,]+/).filter(Boolean);
    const parsed = parseMemberAccounts(members, current.accountId);
    if (!parsed.ok) {
      setGroupError(true);
      setGroupMessage(parsed.message);
      return;
    }
    setBusy(true);
    try {
      const created = await runtime.chat.createGroup(groupName, parsed.members);
      setGroupError(false);
      setGroupMessage(`Created ${created.name}.`);
      navigate(`/groups/${created.id}`);
    } catch (cause) {
      setGroupError(true);
      setGroupMessage(cause instanceof Error ? cause.message : "Could not create that group.");
    } finally {
      setBusy(false);
    }
  }

  const peerHandle = peerView ? formatHandle(peerView.displayName) : "";

  return (
    <div className="stage-stack">
      {runtime.chat.relayNotice() ? (
        <p className="hint" role="status">
          {runtime.chat.relayNotice()}
        </p>
      ) : null}

      {selfChat || !routeAccount ? (
        <section className="card stack">
          <h2>New group chat</h2>
          <p>
            Groups hold up to {MAX_GROUP_ACCOUNTS} accounts. Member IDs must be native{" "}
            <strong>0.0.x</strong> accounts.
          </p>
          <form className="stack" onSubmit={(event) => void createGroup(event)}>
            <input
              value={groupName}
              onChange={(event) => setGroupName(event.target.value)}
              aria-label="Group name"
              placeholder="Group name"
            />
            <input
              value={memberDraft}
              onChange={(event) => setMemberDraft(event.target.value)}
              aria-label="Group member account IDs"
              placeholder="0.0.12345 0.0.67890"
            />
            <button className="btn" type="submit" disabled={busy}>
              Create group
            </button>
          </form>
          <p className={groupError ? "hint err" : "hint"} role={groupError ? "alert" : "status"}>
            {groupMessage}
          </p>
        </section>
      ) : null}

      {routeAccount && routeParse && !routeParse.ok ? (
        <p className="hint err" role="alert">
          {routeParse.message}
        </p>
      ) : null}

      {peerId && peerView ? (
        <section
          className="pane"
          aria-label={
            selfChat ? `Saved Notes for ${current.accountId}` : `Chat with ${peerView.accountId}`
          }
        >
          <ThreadHeader
            avatar={
              <div className="avatar thread-avatar" aria-hidden="true">
                {(selfChat ? "Y" : peerHandle.slice(0, 1)).toUpperCase()}
              </div>
            }
            title={selfChat ? "Saved Notes · You" : peerHandle}
            subtitle={
              selfChat
                ? current.accountId
                : `${peerView.accountId} · ${balanceTinybars === null ? "…" : `${formatTinybars(balanceTinybars)} ℏ`}`
            }
            verified={!selfChat}
          />
          <div className="log" role="log" tabIndex={0} aria-label="Messages">
            {visibleMessages.map((message, index) => {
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
              if (message.amount) {
                return (
                  <div
                    key={`${message.from}-${index}`}
                    className={`pay-receipt${mine ? " me" : ""}`}
                  >
                    {paymentReceiptCopy(message.amount, mine)}
                  </div>
                );
              }
              return (
                <div key={`${message.from}-${index}`} className={`bubble${mine ? " me" : ""}`}>
                  {message.text}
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
              const sent = await runtime.chat.sendAttachment(
                { kind: "dm", peer: target },
                file,
                onProgress,
              );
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
          Open Saved Notes or a conversation from Home. Find wallets and Friends on Connect.
          Messages go through the zero-fee relay when it is configured. HBAR transfers are signed in
          your wallet only when you use the payment stepper.
        </p>
      )}
    </div>
  );
}
