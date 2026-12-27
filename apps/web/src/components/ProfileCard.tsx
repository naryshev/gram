import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useWalletProfile } from "../hooks/useWalletProfile.js";
import { parseAccountId } from "../lib/account.js";
import { APP_ORIGIN } from "../lib/config.js";
import { bookmarkFriend, isFriend, unbookmarkFriend } from "../lib/friends.js";
import { formatHandle } from "../lib/handles.js";
import { formatTinybars } from "../lib/hbar.js";
import { viewProfile } from "../lib/profile.js";
import { useSession } from "../state/session.js";
import { useShell } from "../state/shell.js";
import { useRuntime } from "./RuntimeProvider.js";
import { VerifiedMark } from "./VerifiedMark.js";

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((node) => !node.hasAttribute("disabled") && node.tabIndex !== -1);
}

export function ProfileCardHost() {
  const accountId = useShell((state) => state.profileAccountId);
  const closeProfileCard = useShell((state) => state.closeProfileCard);
  if (!accountId) return null;
  return <ProfileCard accountId={accountId} onClose={closeProfileCard} />;
}

function ProfileCard({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const profile = useWalletProfile(accountId);
  const requestPayment = useShell((state) => state.requestPayment);
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [verified, setVerified] = useState(false);
  const [hbar, setHbar] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [friend, setFriend] = useState(false);
  const parsed = parseAccountId(accountId);
  const view = parsed.ok ? viewProfile(parsed.accountId, profile.data ?? null) : null;
  const own = Boolean(session && parsed.ok && session.accountId === parsed.accountId);

  useEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const closeBtn = dialog?.querySelector<HTMLElement>("[data-profile-close]");
    closeBtn?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !dialog) return;
      const nodes = focusableIn(dialog);
      if (nodes.length === 0) return;
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      previousFocus.current?.focus();
    };
  }, [onClose]);

  useEffect(() => {
    setImageFailed(false);
    setCopied(false);
    setInviteCopied(false);
    setStatus("");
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

  useEffect(() => {
    if (!session || !parsed.ok) return;
    setFriend(isFriend(session.accountId, parsed.accountId));
  }, [parsed.ok, parsed.ok ? parsed.accountId : "", session]);

  if (!parsed.ok || !view || !session) return null;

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

  async function openVerifiedDm(thenPay: boolean) {
    if (!parsed.ok) return;
    setBusy(true);
    setStatus("");
    try {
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
      if (thenPay) requestPayment(parsed.accountId);
    } catch (cause) {
      setStatus(cause instanceof Error ? cause.message : "Could not open that chat.");
    } finally {
      setBusy(false);
    }
  }

  function toggleFriend() {
    if (!session || !parsed.ok) return;
    if (friend) unbookmarkFriend(session.accountId, parsed.accountId);
    else bookmarkFriend(session.accountId, parsed.accountId);
    setFriend(!friend);
  }

  return (
    <div className="profile-card-layer">
      <button
        className="profile-card-backdrop"
        type="button"
        aria-label="Dismiss profile"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        className="profile-card"
        role="dialog"
        aria-modal="true"
        aria-label={own ? "Your profile" : `Profile for ${label}`}
      >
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
          {own ? (
            <div className="profile-card-actions">
              <Link className="btn compact" to={`/chats/${session.accountId}`} onClick={onClose}>
                Saved Notes
              </Link>
              <Link className="ghost compact" to="/settings" onClick={onClose}>
                Settings
              </Link>
              <button className="ghost compact" type="button" onClick={() => void copyAccount()}>
                Copy 0.0.x
              </button>
            </div>
          ) : (
            <div className="profile-card-actions">
              {verified ? (
                <button
                  className="btn compact"
                  type="button"
                  disabled={busy}
                  onClick={() => void openVerifiedDm(false)}
                >
                  Message
                </button>
              ) : (
                <button className="btn compact" type="button" onClick={() => void copyInvite()}>
                  Invite
                </button>
              )}
              {verified ? (
                <button
                  className="ghost compact"
                  type="button"
                  disabled={busy}
                  onClick={() => void openVerifiedDm(true)}
                >
                  Send HBAR
                </button>
              ) : null}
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
    </div>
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
