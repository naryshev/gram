import { confirmIfFramed, isEmbeddedWindow, runAfterFramedConfirmation } from "./FramedConfirm.js";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { APP_ORIGIN } from "../lib/config.js";
import { bookmarkFriend, relationshipForAccount, unbookmarkFriend } from "../lib/friends.js";
import { resolveGroupDisplay } from "../lib/group-settings.js";
import { formatHandle } from "../lib/handles.js";
import { mutualGroups } from "../lib/mutual-groups.js";
import { formatTinybars } from "../lib/hbar.js";
import { openOrStartDm } from "../lib/pending-dms-store.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { FriendRequestInlineForm } from "./FriendRequestInlineForm.js";
import { VerifiedMark } from "./VerifiedMark.js";

export function ProfileCardHost() {
  const accountId = useShell((state) => state.profileAccountId);
  const closeProfileCard = useShell((state) => state.closeProfileCard);
  if (!accountId) return null;
  return <ProfileCard accountId={accountId} onClose={closeProfileCard} />;
}

function ProfileCard({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const friendRequests = useSession((state) => state.friendRequests);
  const sessionGroups = useSession((state) => state.groups);
  const groupSettings = useSession((state) => state.groupSettings);
  const profile = useWalletProfile(accountId);
  const requestPayment = useShell((state) => state.requestPayment);
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [verified, setVerified] = useState(false);
  const [hbar, setHbar] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [friendTick, setFriendTick] = useState(0);
  const [composingRequest, setComposingRequest] = useState(false);
  // Synchronous in-flight guard: rapid double-clicks land before React re-renders `disabled`.
  const actionInFlight = useRef(false);
  const parsed = parseAccountId(accountId);
  const view = parsed.ok ? viewProfile(parsed.accountId, profile.data ?? null) : null;
  const own = Boolean(session && parsed.ok && session.accountId === parsed.accountId);

  useEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (!dialog) return;

    dialog.setAttribute("closedby", "any");
    if (!dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    }

    const closeBtn = dialog.querySelector<HTMLElement>("[data-profile-close]");
    closeBtn?.focus();

    function handleCancel(event: Event) {
      event.preventDefault();
      onClose();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }

    function handleBackdropClick(event: MouseEvent) {
      if (event.target !== dialog) return;
      const card = cardRef.current;
      if (card) {
        const rect = card.getBoundingClientRect();
        const insideCard =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (insideCard) return;
      }
      onClose();
    }

    dialog.addEventListener("cancel", handleCancel);
    dialog.addEventListener("click", handleBackdropClick);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      dialog.removeEventListener("click", handleBackdropClick);
      document.removeEventListener("keydown", handleKeyDown);
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
      previousFocus.current?.focus();
    };
  }, [onClose]);

  useEffect(() => {
    setImageFailed(false);
    setCopied(false);
    setInviteCopied(false);
    setStatus("");
    setComposingRequest(false);
  }, [accountId, view?.avatarUrl]);

  useEffect(() => {
    if (!parsed.ok) return;
    let cancelled = false;
    setVerified(false);
    setHbar(null);
    void runtime.chat
      .lookupWallet(parsed.accountId)
      .then((lookup) => {
        if (cancelled) return;
        setVerified(Boolean(lookup.gramDeviceActive) || own);
        if (lookup.hbar) setHbar(lookup.hbar);
        else if (lookup.tinybars !== null) setHbar(formatTinybars(lookup.tinybars));
      })
      .catch(() => {
        if (!cancelled) setVerified(own);
      });
    void runtime.mirror.getAccount(parsed.accountId).then((account) => {
      if (cancelled || !account) return;
      setHbar(formatTinybars(account.tinybars));
    });
    return () => {
      cancelled = true;
    };
  }, [own, parsed.ok, parsed.ok ? parsed.accountId : "", runtime.chat, runtime.mirror]);

  const relationship =
    session && parsed.ok
      ? relationshipForAccount(session.accountId, parsed.accountId, friendRequests)
      : { kind: "none" as const };
  void friendTick;

  if (!parsed.ok || !view || !session) return null;

  const sharedGroups = mutualGroups(
    sessionGroups.length > 0 ? sessionGroups : runtime.chat.listGroups(),
    session.accountId,
    parsed.accountId,
    (group) => resolveGroupDisplay(group, groupSettings[group.id]).name,
  );
  const handle = formatHandle(view.displayName);
  const showImage = Boolean(view.avatarUrl) && !imageFailed;
  const initial = handle.slice(0, 1).toUpperCase();
  const label = handle;

  async function copyAccount() {
    try {
      await navigator.clipboard.writeText(parsed.ok ? parsed.accountId : accountId);
      setCopied(true);
    } catch {
      setStatus(parsed.ok ? parsed.accountId : accountId);
    }
  }

  async function copyInvite() {
    const link = `${APP_ORIGIN}/connect`;
    try {
      await navigator.clipboard.writeText(link);
      setInviteCopied(true);
    } catch {
      setStatus(link);
    }
  }

  async function openDirectChat(thenPay: boolean) {
    if (!parsed.ok || !session) return;
    setBusy(true);
    setStatus("");
    try {
      if (thenPay) {
        const lookup = await runtime.chat.lookupWallet(parsed.accountId);
        if (!lookup.gramDeviceActive) {
          setStatus(lookup.status || `${parsed.accountId} has no verified Gram device binding.`);
          return;
        }
        const opened = await runtime.chat.openPeer(parsed.accountId);
        setStatus(opened.status);
        if (!opened.topicId) return;
        onClose();
        navigate(`/chats/${parsed.accountId}`);
        requestPayment(parsed.accountId);
        return;
      }
      const opened = await openOrStartDm(runtime.chat, session.accountId, parsed.accountId);
      if (!opened.ok) {
        setStatus(opened.message);
        return;
      }
      onClose();
      navigate(`/chats/${opened.accountId}`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not open that chat.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveFriend() {
    if (!session || !parsed.ok) return;
    if (
      isEmbeddedWindow() &&
      !(await confirmIfFramed(`Remove ${parsed.accountId} from your friends?`))
    )
      return;
    setBusy(true);
    setStatus("");
    try {
      if (runtime.chat.apiConfigured()) {
        await runtime.chat.removeFriend(parsed.accountId);
      } else {
        unbookmarkFriend(session.accountId, parsed.accountId);
      }
      setFriendTick((t) => t + 1);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not remove friend.");
    } finally {
      setBusy(false);
    }
  }

  function handleAddFriendClick() {
    if (!session || !parsed.ok) return;
    if (runtime.chat.apiConfigured()) {
      setStatus("");
      setComposingRequest(true);
      return;
    }
    runAfterFramedConfirmation(`Bookmark ${parsed.accountId} as a friend?`, () => {
      bookmarkFriend(session.accountId, parsed.accountId);
      setFriendTick((t) => t + 1);
    });
  }

  async function handleSendRequest(introMessage: string) {
    if (!parsed.ok || actionInFlight.current) return;
    if (isEmbeddedWindow() && !(await confirmIfFramed(`Send a friend request to ${parsed.accountId}?`))) return;
    actionInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      await runtime.chat.sendFriendRequest(parsed.accountId, introMessage);
      setComposingRequest(false);
      setStatus("Request sent.");
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not send friend request.");
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  async function handleAcceptIncoming(requestId: string) {
    if (!parsed.ok || actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      const accepted = await runtime.chat.acceptFriendRequest(requestId);
      onClose();
      navigate(`/chats/${accepted.peer}`);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not accept request.");
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  async function handleDeclineOrCancel(requestId: string, canceled: boolean) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      await runtime.chat.declineFriendRequest(requestId);
      setStatus(canceled ? "Request canceled." : "Request declined.");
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
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="profile-card-dialog"
      aria-modal="true"
      aria-label={own ? "Your profile" : `Profile for ${label}`}
    >
      <button
        className="profile-card-backdrop"
        type="button"
        aria-label="Dismiss profile"
        tabIndex={-1}
        onClick={onClose}
      />
      <div ref={cardRef} className="profile-card">
        <button
          className="icon-btn profile-card-close"
          type="button"
          aria-label="Close profile"
          data-profile-close=""
          onClick={onClose}
        >
          ×
        </button>
        <div className="profile-card-banner" aria-hidden="true" />
        {showImage ? (
          <img
            className="avatar profile-card-avatar"
            src={view.avatarUrl ?? undefined}
            alt=""
            onError={() => setImageFailed(true)}
          />
        ) : (
          <div className="avatar profile-card-avatar" aria-hidden="true">
            {initial}
          </div>
        )}
        <div className="profile-card-body">
          <div className="profile-footer-handle">
            <b>{handle}</b>
            {verified ? <VerifiedMark tone="gold" /> : null}
          </div>
          <button className="profile-card-account" type="button" onClick={() => void copyAccount()}>
            {parsed.accountId}
          </button>
          {copied ? (
            <p className="hint" role="status">
              Copied
            </p>
          ) : null}
          <p className="profile-card-balance">
            {hbar === null ? "Balance unavailable" : `${hbar} ℏ`}
          </p>
          {view.bio ? <p className="profile-card-bio">{view.bio}</p> : null}
          {!own ? (
            <section className="profile-card-mutual" aria-label="Mutual groups">
              <h3 className="profile-card-mutual-title">
                {sharedGroups.length === 1 ? "1 mutual group" : String(sharedGroups.length) + " mutual groups"}
              </h3>
              {sharedGroups.length > 0 ? (
                <ul className="profile-card-mutual-list">
                  {sharedGroups.map((group) => (
                    <li key={group.id}>
                      <Link
                        className="profile-card-mutual-link"
                        to={"/groups/" + encodeURIComponent(group.id)}
                        onClick={onClose}
                      >
                        <span className="avatar profile-card-mutual-avatar" aria-hidden="true">
                          {group.name.trim().slice(0, 1).toUpperCase() || "#"}
                        </span>
                        <span className="profile-card-mutual-name">{group.name}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="note">No mutual groups</p>
              )}
            </section>
          ) : null}
          {own ? (
            <div className="profile-card-actions">
              <Link className="btn compact" to={`/chats/${session.accountId}`} onClick={onClose}>
                You
              </Link>
              <Link className="ghost compact" to="/settings" onClick={onClose}>
                Settings
              </Link>
              <button className="ghost compact" type="button" onClick={() => void copyAccount()}>
                Copy 0.0.x
              </button>
            </div>
          ) : (
            <>
              <div className="profile-card-actions">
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
                      onClick={onClose}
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
                    <button
                      className="btn compact"
                      type="button"
                      disabled={busy}
                      onClick={() => void openDirectChat(false)}
                    >
                      Message
                    </button>
                    {verified ? (
                      <button
                        className="ghost compact"
                        type="button"
                        disabled={busy}
                        onClick={() => void openDirectChat(true)}
                      >
                        Send HBAR
                      </button>
                    ) : (
                      <button
                        className="ghost compact"
                        type="button"
                        onClick={() => void copyInvite()}
                      >
                        Invite
                      </button>
                    )}
                    {relationship.kind === "friends" ? (
                      <>
                        <span className="request-status-pill is-friend">Friends</span>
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
                      </>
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
              {composingRequest && relationship.kind === "none" ? (
                <FriendRequestInlineForm
                  targetLabel={label}
                  busy={busy}
                  onSubmit={handleSendRequest}
                  onCancel={() => setComposingRequest(false)}
                />
              ) : null}
            </>
          )}
          {inviteCopied ? (
            <p className="hint" role="status">
              Copied
            </p>
          ) : null}
          {status ? (
            <p className="hint" role="status">
              {status}
            </p>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

export function ProfileOpenButton({
  accountId,
  label,
  className,
}: {
  accountId: string;
  label: string;
  className?: string;
}) {
  const openProfileCard = useShell((state) => state.openProfileCard);
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) return null;
  return (
    <button
      className={className ?? "profile-open"}
      type="button"
      aria-label={`Open profile for ${label}`}
      onClick={() => openProfileCard(parsed.accountId)}
    >
      {label}
    </button>
  );
}
