import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PAYMENT_RESEND_CONFIRM } from "../lib/payment-ids.js";
import { formatPaymentUiError, withPaymentOutcome } from "../lib/payment-errors.js";
import { useThreadScroll } from "../hooks/useThreadScroll.js";
import { ThreadLog } from "../components/ThreadLog.js";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { AttachmentBubble } from "../components/AttachmentControls.js";
import { ThreadAvatar } from "../components/ConversationSidebar.js";
import { DeleteMessagesSheet } from "../components/DeleteMessagesSheet.js";
import { MessageComposer } from "../components/MessageComposer.js";
import { MessageEditBar } from "../components/MessageEditBar.js";
import { MessageInfoDialog } from "../components/MessageInfoDialog.js";
import { MessageRow, MessageTimeSeparator } from "../components/MessageRow.js";
import { SelectionBar } from "../components/SelectionBar.js";
import { useMessageActions } from "../hooks/useMessageActions.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSplashRelease } from "../state/splash-release.js";
import { ThreadHeader } from "../components/ThreadHeader.js";
import { useMobileThreadBack } from "../components/MobileThreadContext.js";
import { PaymentBubble } from "../components/PaymentBubble.js";
import { PaymentRequestBubble } from "../components/PaymentRequestBubble.js";
import {
  formatPaymentRequestFallback,
  resolvePaymentRequests,
  type PaymentRequestPayload,
  type ResolvedPaymentRequest,
} from "../lib/payment-request.js";
import type { PendingRequestPayment } from "../components/MessageComposer.js";
import { PaymentResendDialog } from "../components/PaymentResendDialog.js";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { mergeChatBubbles } from "../lib/bubbles.js";
import {
  enqueueOutbox,
  getOutboxSnapshot,
  outboxBubble,
  setOutboxAccount,
  subscribeOutbox,
  flushOutbox,
  flushAllOutbox,
  onOutboxDelivered,
} from "../lib/send-outbox.js";
import { useSyncExternalStore } from "react";
import { formatHandle } from "../lib/handles.js";
import { formatTinybars, parseHbarToTinybars } from "../lib/hbar.js";
import {
  markPeerNotOnGram,
  setPendingDmsAccount,
  usePendingDms,
} from "../lib/pending-dms-store.js";
import { viewProfile } from "../lib/profile.js";
import type { FriendRequest } from "@gram/api-client";
import { VerifiedMark } from "../components/VerifiedMark.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";


function PendingRequestPane({ request }: { request: FriendRequest }) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const openThread = useSession((state) => state.openThread);
  const profile = useWalletProfile(request.fromAccount);
  const view = viewProfile(request.fromAccount, profile.data ?? null);
  const handle = formatHandle(view.displayName);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [imageFailed, setImageFailed] = useState(false);
  // Synchronous in-flight guard: rapid double-clicks land before React re-renders `disabled`.
  const actionInFlight = useRef(false);

  useEffect(() => {
    setImageFailed(false);
    setStatus("");
    let cancelled = false;
    void runtime.chat
      .lookupWallet(request.fromAccount)
      .then((lookup) => {
        if (!cancelled) setVerified(Boolean(lookup.gramDeviceActive));
      })
      .catch(() => {
        if (!cancelled) setVerified(false);
      });
    return () => {
      cancelled = true;
    };
  }, [request.fromAccount, runtime.chat]);

  const showImage = Boolean(view.avatarUrl) && !imageFailed;

  async function handleAccept() {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      const accepted = await runtime.chat.acceptFriendRequest(request.id);
      openThread(accepted.peer);
      navigate(`/chats/${accepted.peer}`, { replace: true });
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not accept request.");
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  async function handleDecline() {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      await runtime.chat.declineFriendRequest(request.id);
      navigate("/chats", { replace: true });
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not decline request.");
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="stage-stack chat-stage">
      <section className="pane pending-request-pane" aria-label={`Message request from ${handle}`}>
        <ThreadHeader
          avatar={<ThreadAvatar accountId={request.fromAccount} label={handle} />}
          title={handle}
          subtitle={request.fromAccount}
          verified={verified}
          profileAccountId={request.fromAccount}
          profileLabel={handle}
        />
        <div className="log pending-request-body" role="region" aria-label="Pending message request">
          <div className="pending-request-hero">
            {showImage ? (
              <img
                className="avatar pending-request-avatar"
                src={view.avatarUrl ?? undefined}
                alt=""
                onError={() => setImageFailed(true)}
              />
            ) : (
              <div className="avatar pending-request-avatar" aria-hidden="true">
                {handle.slice(0, 1).toUpperCase()}
              </div>
            )}
            <div className="pending-request-identity">
              <span className="pending-request-handle">
                <b>{handle}</b>
                {verified ? <VerifiedMark tone="gold" /> : null}
              </span>
              <small>{request.fromAccount}</small>
            </div>
          </div>

          {request.introMessage ? (
            <div className="pending-intro-wrap">
              <span className="pending-intro-label">Intro message</span>
              <div className="bubble pending-intro-bubble">{request.introMessage}</div>
            </div>
          ) : null}

          <p className="encrypt-pill pending-request-note">
            Accept this request to start an end-to-end encrypted chat
          </p>

          {status ? (
            <p className="hint err" role="alert">
              {status}
            </p>
          ) : null}
        </div>

        <div className="pending-request-actions" role="group" aria-label="Request actions">
          <button
            className="ghost"
            type="button"
            disabled={busy}
            onClick={() => void handleDecline()}
          >
            Decline
          </button>
          <button
            className="btn"
            type="button"
            disabled={busy}
            onClick={() => void handleAccept()}
          >
            Accept
          </button>
        </div>
      </section>
    </div>
  );
}

export function ChatsPage() {
  const { accountId: routeAccount, requestId } = useParams();
  const location = useLocation();
  // Desktop root (/): no auto-opened chat, the right pane stays blank --canvas.
  // Deep links (/chats/:accountId, requests) and mobile are unchanged.
  const desktopBlank =
    !routeAccount &&
    !requestId &&
    location.pathname === "/" &&
    !(typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches);
  const navigate = useNavigate();
  const mobileThreadBack = useMobileThreadBack();
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const threads = useSession((state) => state.threads);
  const threadActivity = useSession((state) => state.threadActivity);
  const friendRequests = useSession((state) => state.friendRequests);
  const openThread = useSession((state) => state.openThread);
  const appendMessage = useSession((state) => state.appendMessage);
  const setThread = useSession((state) => state.setThread);
  const [balanceTinybars, setBalanceTinybars] = useState<bigint | null>(null);
  const [resendPrompt, setResendPrompt] = useState<{ id: number; text: string } | null>(null);
  const [retryError, setRetryError] = useState("");
  const [payingRequest, setPayingRequest] = useState<PendingRequestPayment | null>(null);
  const [requestBusyId, setRequestBusyId] = useState<string | null>(null);
  const resendResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
  const resendPromptIdRef = useRef(0);
  const showResendPrompt = (text: string) => {
    const id = resendPromptIdRef.current + 1;
    resendPromptIdRef.current = id;
    setResendPrompt({ id, text });
  };
  const threadQuery = useShell((state) => state.threadQuery);

  const routeParse = routeAccount ? parseAccountId(routeAccount) : null;
  const peerId = requestId
    ? ""
    : routeAccount
      ? routeParse?.ok
        ? routeParse.accountId
        : ""
      : desktopBlank
        ? ""
        : (session?.accountId ?? "");
  const peerProfile = useWalletProfile(session && peerId ? peerId : undefined);
  const peerView = peerId ? viewProfile(peerId, peerProfile.data ?? null) : null;
  const messages = peerId ? (threads[peerId] ?? []) : [];
  const outboxSnap = useSyncExternalStore(subscribeOutbox, getOutboxSnapshot, getOutboxSnapshot);

  useEffect(() => {
    if (!session) return;
    setOutboxAccount(session.accountId);
    flushAllOutbox(runtime.chat, session.accountId);
    void runtime.chat.resumePendingPayments?.();
    const offDelivered = onOutboxDelivered((peer, bubble) => {
      if (useSession.getState().session?.accountId !== session.accountId) return;
      const local = useSession.getState().threads[peer] ?? [];
      setThread(peer, mergeChatBubbles(local.filter((m) => m.id !== bubble.id), [bubble]));
    });
    const offRealtime = runtime.chat.onRealtime(() => {
      flushAllOutbox(runtime.chat, session.accountId);
    });
    return () => {
      offDelivered();
      offRealtime();
    };
  }, [runtime.chat, session, setThread]);

  const visibleMessages = useMemo(() => {
    const needle = threadQuery.trim().toLowerCase();
    const extra =
      session && peerId && outboxSnap.accountId === session.accountId
        ? (outboxSnap.items[peerId] ?? []).map((item) => outboxBubble(session.accountId, item))
        : [];
    const all = extra.length > 0 ? [...messages.filter((m) => !extra.some((e) => e.id === m.id)), ...extra] : messages;
    if (!needle) return all;
    return all.filter((message) =>
      `${message.text ?? ""} ${message.amount ?? ""} ${message.attachment?.name ?? ""}`
        .toLowerCase()
        .includes(needle),
    );
  }, [messages, threadQuery, outboxSnap, peerId, session]);
  const selfChat = Boolean(session && peerId === session.accountId);
  const msgActions = useMessageActions(peerId || null, visibleMessages);
  const pendingDms = usePendingDms(session?.accountId);
  const outgoingPending = peerId && !selfChat ? pendingDms.outgoing[peerId] : undefined;
  const incomingPending =
    peerId && !selfChat
      ? pendingDms.incoming.find((item) => item.sender === peerId)
      : undefined;
  const hasActiveDm = Boolean(
    peerId &&
      !selfChat &&
      (runtime.chat.hasActiveDm?.(peerId) || runtime.chat.hasKnownDm?.(peerId)),
  );
  const resolvedPayRequests = useMemo(
    () => resolvePaymentRequests(visibleMessages),
    [visibleMessages],
  );
  const displayMessages = resolvedPayRequests.visible;
  const peerNotOnGram = Boolean(
    peerId &&
      !selfChat &&
      !hasActiveDm &&
      (pendingDms.notOnGram[peerId] || Boolean(outgoingPending)),
  );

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

  const splashReleased = useSplashRelease((state) => state.splashReleased);
  useEffect(() => {
    if (!session || !splashReleased) return;
    let cancelled = false;
    // May run before ensureReady() created the engine; App retries after startup.
    void runtime.chat.openSelf().catch(() => null).then((opened) => {
      if (cancelled || !opened?.topicId) return;
      openThread(session.accountId);
      const mobile =
        typeof window.matchMedia === "function" && window.matchMedia("(max-width: 767px)").matches;
      const desktopRoot = location.pathname === "/";
      if (!routeAccount && !requestId && !mobile && !desktopRoot) navigate(`/chats/${session.accountId}`, { replace: true });
    });
    return () => {
      cancelled = true;
    };
  }, [navigate, openThread, requestId, routeAccount, runtime.chat, session, splashReleased, location.pathname]);

  useEffect(() => {
    if (!session || !peerId || !splashReleased || peerId === session.accountId) return;
    if (runtime.chat.hasActiveDm?.(peerId) || runtime.chat.hasKnownDm?.(peerId)) return;
    let cancelled = false;
    setPendingDmsAccount(session.accountId);
    void runtime.chat
      .lookupWallet(peerId)
      .then(async (lookup) => {
        if (cancelled) return;
        if (!lookup.gramDeviceActive) {
          markPeerNotOnGram(session.accountId, peerId, true);
          return;
        }
        const opened = await runtime.chat.openPeer(peerId);
        if (!cancelled) markPeerNotOnGram(session.accountId, peerId, !opened.topicId);
      })
      .catch(() => {
        if (!cancelled) markPeerNotOnGram(session.accountId, peerId, true);
      });
    return () => {
      cancelled = true;
    };
  }, [peerId, runtime.chat, session, splashReleased]);

  useEffect(() => {
    if (!session || !peerId) return;
    // Paint cached gram-bubbles / self notes as soon as the thread opens.
    const cached = runtime.chat.cachedThreadBubbles()[peerId] ?? [];
    const local = useSession.getState().threads[peerId] ?? [];
    if (cached.length > 0 && local.length === 0) setThread(peerId, cached);
  }, [peerId, runtime.chat, session, setThread]);

  useEffect(() => {
    if (!session || !peerId || !splashReleased) return;
    let cancelled = false;
    const tick = async () => {
      await runtime.chat.pollInbox();
      const loaded = await runtime.chat.loadThread(peerId);
      if (cancelled) return;
      if (peerId === session.accountId) {
        // Never blank a self chat that already shows cached notes.
        const local = useSession.getState().threads[peerId] ?? [];
        if (loaded.length > 0 || local.length === 0) setThread(peerId, loaded);
        return;
      }
      if (loaded.length > 0) {
        const local = useSession.getState().threads[peerId] ?? [];
        setThread(peerId, mergeChatBubbles(local, loaded));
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
  }, [peerId, runtime.chat, session, setThread, splashReleased]);

  const logRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const stickPeer = useRef<string | null>(null);
  const stickAccount = useRef<string | null>(null);
  const threadScroll = useThreadScroll({
    threadKey: peerId || null,
    messages: visibleMessages,
    selfId: session?.accountId,
    external: { logRef, stickToBottom },
  });

  useLayoutEffect(() => {
    const accountId = session?.accountId ?? null;
    if (stickPeer.current !== peerId || stickAccount.current !== accountId) {
      stickPeer.current = peerId;
      stickAccount.current = accountId;
      stickToBottom.current = true;
    }
    const log = logRef.current;
    if (!log || !peerId || !stickToBottom.current) return;
    log.scrollTop = log.scrollHeight;
  }, [peerId, session?.accountId, visibleMessages]);

  if (requestId) {
    if (!session) {
      return (
        <section className="card stack">
          <h2>Connect a wallet</h2>
          <p>Sign in with a Hedera wallet to view message requests.</p>
          <Link className="btn" to="/connect">
            Connect a wallet
          </Link>
        </section>
      );
    }
    const pending = friendRequests.incoming.find(
      (item) => item.id === requestId && item.status === "pending",
    );
    if (!pending) {
      return (
        <section className="card stack">
          <h2>Request unavailable</h2>
          <p className="note">This message request is no longer pending.</p>
          <Link
            className="ghost compact"
            to="/chats"
            onClick={(event) => {
              if (
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                event.button !== 0
              ) {
                return;
              }
              mobileThreadBack?.(event);
            }}
          >
            Back to chats
          </Link>
        </section>
      );
    }
    return <PendingRequestPane request={pending} />;
  }

  if (routeAccount && routeParse && !routeParse.ok) {
    return (
      <section className="card stack">
        <p className="hint err" role="alert">
          {routeParse.message}
        </p>
      </section>
    );
  }

  if (!session) {
    return (
      <section className="card stack">
        <h2>Connect to open chats</h2>
        <p>Connect a Hedera wallet, then open Saved Notes, DMs, and group chats from Chats.</p>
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
    // Optimistic send: show the bubble immediately and deliver it (in order) once the
    // thread is ready. Never blocks the user with a "still loading" error.
    setOutboxAccount(current.accountId);
    enqueueOutbox(current.accountId, target, text);
    void flushOutbox(runtime.chat, current.accountId, target);
  }

  async function postPaymentRequest(target: string, payload: PaymentRequestPayload) {
    const fallbackText = formatPaymentRequestFallback(payload);
    const id = payload.action === "request" ? payload.requestId : crypto.randomUUID();
    if (runtime.chat.sendPaymentRequest) {
      const sent = await runtime.chat.sendPaymentRequest(target, payload);
      if (sent) {
        appendMessage(target, sent);
      } else {
        appendMessage(target, {
          id,
          from: current.accountId,
          text: fallbackText,
          paymentRequest: payload,
        });
      }
      return;
    }
    await runtime.chat.sendText(target, fallbackText, id);
    appendMessage(target, {
      id,
      from: current.accountId,
      text: fallbackText,
      paymentRequest: payload,
    });
  }

  async function sendPayRequest(raw: string, target = peerId) {
    if (!target || target === current.accountId) return;
    const parsed = parseHbarToTinybars(raw);
    if (!parsed.ok) throw new Error(parsed.message);
    const requestId = crypto.randomUUID();
    await postPaymentRequest(target, {
      action: "request",
      requestId,
      tinybars: parsed.tinybars.toString(),
    });
  }

  async function handleDeclineRequest(req: ResolvedPaymentRequest) {
    const target = peerId;
    if (!target) return;
    setRequestBusyId(req.requestId);
    try {
      await postPaymentRequest(target, {
        action: "decline",
        requestId: req.requestId,
        tinybars: req.tinybars,
      });
    } catch (cause) {
      setRetryError(cause instanceof Error ? cause.message : "Could not decline request.");
    } finally {
      setRequestBusyId(null);
    }
  }

  async function handleCancelRequest(req: ResolvedPaymentRequest) {
    const target = peerId;
    if (!target) return;
    setRequestBusyId(req.requestId);
    try {
      await postPaymentRequest(target, {
        action: "cancel",
        requestId: req.requestId,
        tinybars: req.tinybars,
      });
    } catch (cause) {
      setRetryError(cause instanceof Error ? cause.message : "Could not cancel request.");
    } finally {
      setRequestBusyId(null);
    }
  }

  async function sendPay(raw: string, target = peerId) {
    if (!target) return;
    const parsed = parseHbarToTinybars(raw);
    if (!parsed.ok) throw new Error(parsed.message);
    if (balanceTinybars !== null && parsed.tinybars > balanceTinybars) {
      throw new Error("That amount is more than the wallet balance.");
    }
    const optimisticId = crypto.randomUUID();
    appendMessage(target, {
      id: optimisticId,
      from: current.accountId,
      amount: formatTinybars(parsed.tinybars),
      tinybars: parsed.tinybars.toString(),
      paymentFrom: current.accountId,
      paymentTo: target,
      paymentNetwork: "mainnet",
      paymentStatus: "sending",
      sending: true,
    });
    let sentResult: Awaited<ReturnType<typeof runtime.chat.sendHbar>> | undefined;
    try {
      let sent;
      try {
        sent = await runtime.chat.sendHbar(target, parsed.tinybars);
      } catch (cause) {
        const failure = cause instanceof Error ? (cause as { paymentFailure?: string }).paymentFailure : undefined;
        if (failure !== PAYMENT_RESEND_CONFIRM) throw cause;
        let prompt = cause;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const confirmed = await new Promise<boolean>((resolve) => {
            resendResolveRef.current = resolve;
            showResendPrompt(
              prompt instanceof Error ? prompt.message : "You may have already sent HBAR to this person, send again?",
            );
          });
          if (!confirmed) throw withPaymentOutcome("Payment was not sent again.", "unsent");
          try {
            sent = await runtime.chat.sendHbar(target, parsed.tinybars, {
              confirmResend: true,
              confirmToken:
                prompt instanceof Error ? (prompt as { paymentConfirmToken?: string }).paymentConfirmToken : undefined,
            });
            break;
          } catch (retryCause) {
            const retryFailure =
              retryCause instanceof Error ? (retryCause as { paymentFailure?: string }).paymentFailure : undefined;
            if (retryFailure !== PAYMENT_RESEND_CONFIRM || attempt === 2) {
              throw retryFailure === PAYMENT_RESEND_CONFIRM
                ? withPaymentOutcome("Payment was not sent again.", "unsent")
                : retryCause;
            }
            prompt = retryCause;
          }
        }
      }
      sentResult = sent;
      const loaded = await runtime.chat.loadThread(target);
      if (loaded.length > 0) setThread(target, loaded);
      else if (sent?.bubble) appendMessage(target, sent.bubble);
    } catch (cause) {
      const loaded = await runtime.chat.loadThread(target).catch(() => []);
      if (loaded.length > 0) setThread(target, loaded);
      if (cause instanceof Error && /still confirming/i.test(cause.message)) {
        const currentThread = useSession.getState().threads[target] ?? loaded;
        setThread(
          target,
          currentThread.map((bubble) =>
            bubble.id === optimisticId ? { ...bubble, paymentStatus: "confirming", sending: false } : bubble,
          ),
        );
      }
      throw cause;
    }
    const account = await runtime.mirror.getAccount(current.accountId);
    setBalanceTinybars(account?.tinybars ?? 0n);
    return sentResult;
  }

  const peerHandle = peerView ? formatHandle(peerView.displayName) : "";

  return (
    <div className="stage-stack chat-stage">
      {runtime.chat.relayNotice() ? (
        <p className="hint" role="status">
          {runtime.chat.relayNotice()}
        </p>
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
            selfChat ? `You · ${current.accountId}` : `Chat with ${peerView.accountId}`
          }
        >
          <ThreadHeader
            typingThreadKey={peerId}
            avatar={
              selfChat ? (
                <ThreadAvatar accountId={current.accountId} label="You" fallback="Y" />
              ) : (
                <div className="avatar thread-avatar" aria-hidden="true">
                  {peerHandle.slice(0, 1).toUpperCase()}
                </div>
              )
            }
            title={
              selfChat || (peerId && current.accountId === peerId) || routeAccount === current.accountId
                ? "You"
                : peerHandle
            }
            subtitle={
              selfChat
                ? current.accountId
                : `${peerView.accountId} · ${balanceTinybars === null ? "…" : `${formatTinybars(balanceTinybars)} ℏ`}`
            }
            verified={!selfChat && !peerNotOnGram}
            profileAccountId={selfChat ? undefined : peerId}
            profileLabel={selfChat ? undefined : peerHandle}
            selectionMode={msgActions.selectionMode}
            onExitSelection={msgActions.exitSelection}
          />
          {retryError ? (
            <p className="hint err" role="alert" data-testid="payment-retry-error">
              {retryError}
            </p>
          ) : null}
          {pendingDms.queueLocked && peerId && !selfChat ? (
            <div className="pending-dm-banner is-error" role="alert" data-testid="pending-queue-locked">
              <span>
                Queued messages on this device couldn&apos;t be decrypted. They were kept and not
                overwritten.
              </span>
            </div>
          ) : null}
          {incomingPending && visibleMessages.length === 0 ? (
            <div className="pending-dm-banner" role="status" data-testid="incoming-pending-banner">
              <span className="pending-dm-banner-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="15" height="15" focusable="false">
                  <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path
                    d="M8 4.5V8l2.4 1.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span>
                {incomingPending.count}{" "}
                {incomingPending.count === 1 ? "message" : "messages"} waiting from{" "}
                {incomingPending.sender} — they&apos;ll appear when their device comes online.
              </span>
              <button
                type="button"
                className="pending-dm-dismiss"
                data-testid="incoming-pending-dismiss"
                onClick={() => {
                  void runtime.chat.dismissIncomingPendingDm?.(incomingPending.sender);
                }}
              >
                Dismiss
              </button>
            </div>
          ) : peerNotOnGram ? (
            <div className="pending-dm-banner" role="status" data-testid="pending-dm-banner">
              <span className="pending-dm-banner-icon" aria-hidden="true">
                <svg viewBox="0 0 16 16" width="15" height="15" focusable="false">
                  <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  <path
                    d="M8 4.5V8l2.4 1.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span>
                {peerId} isn&apos;t on Gram yet — messages will be delivered when they join.
                {outgoingPending && outgoingPending.serverCount > outgoingPending.localMessages.length
                  ? ` (${outgoingPending.serverCount} pending)`
                  : ""}
              </span>
            </div>
          ) : null}
          <ThreadLog
            logRef={logRef}
            showScrollDown={threadScroll.showScrollDown}
            unreadBelow={threadScroll.unreadBelow}
            onJumpToLatest={threadScroll.jumpToLatest}
            className="log"
            role="log"
            tabIndex={0}
            aria-label="Messages"
            onScroll={(event) => {
              const log = event.currentTarget;
              const distance = log.scrollHeight - log.scrollTop - log.clientHeight;
              stickToBottom.current = distance < 48;
            }}
          >
            <p className="encrypt-pill">Messages are end-to-end encrypted</p>
            {peerId &&
            (runtime.chat.hasUndecryptableMessages?.(peerId) ||
              (visibleMessages.length === 0 && (threadActivity[peerId]?.messageCount ?? 0) > 0)) ? (
              <p className="encrypt-pill undecryptable-notice" role="status">
                Messages from before this device was linked can&apos;t be shown
              </p>
            ) : null}
            {displayMessages.map((message, index) => {
              const mine = message.from === current.accountId;
              return (
                <Fragment key={message.id ?? `${message.from}-${index}`}>
                  <MessageTimeSeparator messages={visibleMessages} index={index} />
                  <MessageRow
                  threadKey={peerId}
                  message={message}
                  mine={mine}
                  actions={msgActions.callbacks}
                  selectionMode={msgActions.selectionMode}
                  selected={msgActions.isSelected(message)}
                  onToggleSelect={msgActions.toggleSelect}
                  onQueueRetried={() => {
                    if (peerId) void runtime.chat.loadThread(peerId).then((rows) => setThread(peerId, rows));
                  }}
                >
                  {message.attachment ? (
                    <AttachmentBubble message={message} mine={mine} />
                  ) : message.paymentRequest?.action === "request" ? (
                    <PaymentRequestBubble
                      request={
                        resolvedPayRequests.requests.get(message.paymentRequest.requestId) ?? {
                          requestId: message.paymentRequest.requestId,
                          tinybars: message.paymentRequest.tinybars,
                          amount: formatTinybars(BigInt(message.paymentRequest.tinybars)),
                          requester: message.from,
                          status: "open",
                        }
                      }
                      mine={mine}
                      busy={requestBusyId === message.paymentRequest.requestId}
                      onPay={(req) => {
                        setPayingRequest({
                          requestId: req.requestId,
                          amount: req.amount,
                          tinybars: req.tinybars,
                        });
                      }}
                      onDecline={(req) => {
                        void handleDeclineRequest(req);
                      }}
                      onCancel={(req) => {
                        void handleCancelRequest(req);
                      }}
                    />
                  ) : message.amount ? (
                    <PaymentBubble
                      message={message}
                      mine={mine}
                      onRetry={
                        message.transactionId
                          ? () => {
                              void (async () => {
                                setRetryError("");
    setPayingRequest(null);
                                try {
                                  await runtime.chat.retryPayment?.(peerId, message.transactionId!);
                                } catch (cause) {
                                  const failure =
                                    cause instanceof Error
                                      ? (cause as { paymentFailure?: string }).paymentFailure
                                      : undefined;
                                  if (failure !== PAYMENT_RESEND_CONFIRM) {
                                    setRetryError(formatPaymentUiError(cause, "Payment retry failed."));
                                    return;
                                  }
                                  let prompt = cause;
                                  let retried = false;
                                  for (let attempt = 0; attempt < 3; attempt += 1) {
                                    const confirmed = await new Promise<boolean>((resolve) => {
                                      resendResolveRef.current = resolve;
                                      showResendPrompt(
                                        prompt instanceof Error
                                          ? prompt.message
                                          : "You may have already sent HBAR to this person, send again?",
                                      );
                                    });
                                    if (!confirmed) return;
                                    try {
                                      await runtime.chat.retryPayment?.(peerId, message.transactionId!, {
                                        confirmResend: true,
                                        confirmToken:
                                          prompt instanceof Error
                                            ? (prompt as { paymentConfirmToken?: string }).paymentConfirmToken
                                            : undefined,
                                      });
                                      retried = true;
                                      break;
                                    } catch (retryCause) {
                                      const retryFailure =
                                        retryCause instanceof Error
                                          ? (retryCause as { paymentFailure?: string }).paymentFailure
                                          : undefined;
                                      if (retryFailure !== PAYMENT_RESEND_CONFIRM || attempt === 2) {
                                        setRetryError(
                                          retryFailure === PAYMENT_RESEND_CONFIRM
                                            ? "Payment NOT sent. Payment was not sent again."
                                            : formatPaymentUiError(retryCause, "Payment retry failed."),
                                        );
                                        return;
                                      }
                                      prompt = retryCause;
                                    }
                                  }
                                  if (!retried) return;
                                }
                                const rows = await runtime.chat.loadThread(peerId);
                                setThread(peerId, rows);
                              })();
                            }
                          : undefined
                      }
                      onDismiss={
                        message.transactionId
                          ? () => {
                              runtime.chat.dismissPayment?.(peerId, message.transactionId!);
                              void runtime.chat.loadThread(peerId).then((rows) => setThread(peerId, rows));
                            }
                          : undefined
                      }
                    />
                  ) : (
                    <div className={`bubble${mine ? " me" : ""}`}>{message.text}</div>
                  )}
                </MessageRow>
                </Fragment>
              );
            })}
          </ThreadLog>
          {msgActions.editingMessage ? (
            <MessageEditBar
              message={msgActions.editingMessage}
              busy={msgActions.editBusy}
              error={msgActions.actionError}
              onCancel={msgActions.cancelEdit}
              onSave={msgActions.saveEdit}
            />
          ) : msgActions.selectionMode ? (
            <SelectionBar
              count={msgActions.selectedMessages.length}
              onDelete={msgActions.openDeleteSelected}
            />
          ) : (
            <MessageComposer
              key={peerId}
              conversationId={peerId}
              placeholder={selfChat ? "Message yourself" : "Type a message"}
              inputAriaLabel="Message"
              disabled={!peerId}
              allowPayment={!selfChat}
              paymentDisabledHint={selfChat ? "Open a DM to send HBAR" : undefined}
              paymentRecipient={
                selfChat || !peerId
                  ? undefined
                  : {
                      accountId: peerView.accountId,
                      name: peerHandle,
                      avatarText: peerHandle.slice(0, 1).toUpperCase(),
                    }
              }
              balanceTinybars={balanceTinybars}
              pendingRequestPay={selfChat ? null : payingRequest}
              onClearPendingRequestPay={() => setPayingRequest(null)}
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
                      const activeReq = payingRequest;
                      const sent = await sendPay(raw, target);
                      if (activeReq && sent?.transactionId) {
                        await postPaymentRequest(target, {
                          action: "paid",
                          requestId: activeReq.requestId,
                          tinybars: activeReq.tinybars,
                          transactionId: sent.transactionId,
                        });
                      }
                    }
              }
              onSendPaymentRequest={
                selfChat
                  ? undefined
                  : async (raw) => {
                      const target = peerId;
                      if (!target) return;
                      await sendPayRequest(raw, target);
                    }
              }
            />
          )}
          <DeleteMessagesSheet
            messages={msgActions.deleteSheetMessages}
            canDeleteForEveryone={msgActions.canDeleteSheetForEveryone}
            busy={msgActions.deleteBusy}
            onDeleteForEveryone={msgActions.confirmDeleteForEveryone}
            onDeleteForMe={msgActions.confirmDeleteForMe}
            onClose={msgActions.closeDeleteSheet}
          />
          <MessageInfoDialog
            message={msgActions.infoMessage}
            threadKey={peerId}
            onClose={msgActions.closeInfo}
          />
        </section>
      ) : desktopBlank ? (
        <div className="empty-canvas desktop-blank-pane" data-testid="desktop-blank-pane" aria-hidden="true" />
      ) : (
        <div className="empty-canvas">
          <p className="note">
            Open Saved Notes or a conversation from Chats. Find wallets and Friends on Connect.
            Messages go through the zero-fee relay when it is configured. HBAR transfers are signed
            in your wallet only when you use the payment stepper.
          </p>
        </div>
      )}
      {resendPrompt ? (
        <PaymentResendDialog
          prompt={resendPrompt.text}
          promptId={resendPrompt.id}
          onClose={(promptId) => {
            if (promptId !== resendPromptIdRef.current) return;
            resendResolveRef.current?.(false);
            resendResolveRef.current = null;
            setResendPrompt(null);
          }}
          onConfirm={(promptId) => {
            if (promptId !== resendPromptIdRef.current) return;
            resendResolveRef.current?.(true);
            resendResolveRef.current = null;
            setResendPrompt(null);
          }}
        />
      ) : null}
    </div>
  );
}
