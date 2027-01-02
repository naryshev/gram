import { useState } from "react";
import type { VerifiedDapp, VerifiedNotification } from "../lib/notify-crypto.js";
import {
  SECRET_WARNING_BANNER,
  decodePunycodeDomain,
  formatDomainDisplay,
  validateNotificationUrl,
} from "../lib/notify-guards.js";
import { VerifiedMark } from "./VerifiedMark.js";

export interface DappNotificationCardProps {
  notification: VerifiedNotification;
  verifyDappFresh?: (dappId: string) => Promise<VerifiedDapp | null>;
  onAllow?: () => Promise<void>;
  onDecline?: () => Promise<void>;
  onMute?: () => Promise<void>;
  onUnsubscribe?: () => Promise<void>;
  onDelete?: () => Promise<void>;
}

export function DappNotificationCard({
  notification,
  verifyDappFresh,
  onAllow,
  onDecline,
  onMute,
  onUnsubscribe,
  onDelete,
}: DappNotificationCardProps) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [confirmUrl, setConfirmUrl] = useState<{
    href: string;
    hostDisplay: string;
    asciiHost: string;
    senderDomain: string;
  } | null>(null);
  const [linkBlockedNotice, setLinkBlockedNotice] = useState("");
  const [badgeDetailsOpen, setBadgeDetailsOpen] = useState(false);

  const isSecurity = notification.category === "security";
  const isBlocked = notification.secretCheck.blocked;
  const isRequest = notification.box === "requests";
  const primaryDomain = notification.dapp.domains[0] ?? "";
  const domainDisplay = primaryDomain ? formatDomainDisplay(primaryDomain) : "";

  async function runAction(fn?: () => Promise<void>) {
    if (!fn || busy) return;
    setBusy(true);
    setActionError("");
    try {
      await fn();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Action failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleLinkClick() {
    setLinkBlockedNotice("");
    if (isBlocked || isRequest || !notification.url) return;
    // Re-check against current registry domains at click time (C4).
    const freshDapp = verifyDappFresh
      ? await verifyDappFresh(notification.dappId).catch(() => null)
      : notification.dapp;
    if (!freshDapp) {
      setLinkBlockedNotice("Sender is no longer approved. Link blocked.");
      return;
    }
    const recheck = validateNotificationUrl(notification.url, freshDapp.domains);
    if (!recheck.allowed || !recheck.href || !recheck.host) {
      setLinkBlockedNotice("Link host is not in this dApp's registered domains.");
      return;
    }
    const decoded = decodePunycodeDomain(recheck.host);
    setConfirmUrl({
      href: recheck.href,
      hostDisplay: formatDomainDisplay(recheck.host),
      asciiHost: decoded.ascii,
      senderDomain: formatDomainDisplay(freshDapp.domains[0] ?? recheck.host),
    });
  }

  return (
    <article
      className={`dapp-notify-card${isSecurity ? " is-security" : ""}${isBlocked ? " is-blocked" : ""}`}
      data-testid="dapp-notification-card"
      data-category={notification.category}
    >
      <div className="dapp-notify-safety-banner" role="note" data-testid="dapp-safety-banner">
        {SECRET_WARNING_BANNER}
      </div>

      <header className="dapp-notify-header">
        <div className="dapp-notify-sender">
          <button
            type="button"
            className="dapp-notify-badge"
            data-testid="dapp-approved-badge"
            aria-expanded={badgeDetailsOpen}
            onClick={() => setBadgeDetailsOpen((prev) => !prev)}
          >
            <VerifiedMark tone="gold" />
            <span>{notification.dapp.badge}</span>
          </button>
          {domainDisplay ? (
            <span className="dapp-notify-domain" data-testid="dapp-verified-domain">
              {domainDisplay}
            </span>
          ) : null}
        </div>
        <span
          className={`dapp-notify-category-pill${isSecurity ? " is-security" : ""}`}
          data-testid="dapp-category-pill"
        >
          {isSecurity
            ? "Security alert"
            : notification.category === "update"
              ? "Update"
              : "Service"}
        </span>
      </header>

      {badgeDetailsOpen ? (
        <div className="dapp-notify-badge-details" data-testid="dapp-badge-details" role="region" aria-label="Sender verification details">
          <strong>Approved by Gram</strong>
          <p>Owner wallet: {notification.dapp.account}</p>
          <p>dApp ID: {notification.dapp.dappId}</p>
          <p>
            Registered domains:{" "}
            {notification.dapp.domains.map((domain) => formatDomainDisplay(domain)).join(", ")}
          </p>
          {notification.dapp.approvedAt ? <p>Approved at: {notification.dapp.approvedAt}</p> : null}
        </div>
      ) : null}

      {isBlocked ? (
        <div className="dapp-notify-blocked" role="alert" data-testid="dapp-secret-blocked">
          <strong>Alert blocked</strong>
          <p>
            This notification appeared to ask for a seed phrase, recovery phrase, or private key.
            Its content and links were hidden for your safety.
          </p>
        </div>
      ) : (
        <div className="dapp-notify-content" data-testid="dapp-notification-content">
          <h3 className="dapp-notify-title">{notification.title}</h3>
          <p className="dapp-notify-body">{notification.body}</p>
          {notification.url ? (
            !isRequest && notification.urlCheck.allowed && notification.urlCheck.href ? (
              <div className="dapp-notify-link-row">
                <button
                  type="button"
                  className="ghost compact dapp-notify-link-trigger"
                  data-testid="dapp-link-trigger"
                  onClick={() => void handleLinkClick()}
                >
                  Open {formatDomainDisplay(notification.urlCheck.host ?? "")}
                </button>
              </div>
            ) : (
              <p className="dapp-notify-plain-url" data-testid="dapp-unverified-url">
                {notification.url}
                {isRequest ? " (Allow this dApp to enable links)" : ""}
              </p>
            )
          ) : null}
          {linkBlockedNotice ? (
            <p className="hint err" role="alert">
              {linkBlockedNotice}
            </p>
          ) : null}
        </div>
      )}

      {confirmUrl ? (
        <div
          className="dapp-notify-confirm-sheet"
          role="dialog"
          aria-label="Confirm external link"
          data-testid="dapp-link-confirm-sheet"
        >
          <h4>Open external link?</h4>
          <p className="dapp-notify-confirm-host">
            Destination: <strong>{confirmUrl.hostDisplay}</strong>
          </p>
          <p className="dapp-notify-confirm-sender">
            Verified sender domain: {confirmUrl.senderDomain}
          </p>
          <p className="dapp-notify-confirm-url" data-testid="dapp-confirm-full-url">
            {confirmUrl.href}
          </p>
          <div className="dapp-notify-actions">
            <a
              className="btn compact"
              href={confirmUrl.href}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="dapp-confirm-open"
              onClick={() => setConfirmUrl(null)}
            >
              Open link
            </a>
            <button
              type="button"
              className="ghost compact"
              onClick={() => setConfirmUrl(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {notification.box === "requests" ? (
        <div className="dapp-notify-request-footer">
          <p className="note">
            Declining is permanent and blocks future requests from this dApp and its owner account.
          </p>
          <div className="dapp-notify-actions">
            {onAllow ? (
              <button
                type="button"
                className="btn compact"
                disabled={busy}
                onClick={() => void runAction(onAllow)}
              >
                Allow
              </button>
            ) : null}
            {onDecline ? (
              <button
                type="button"
                className="ghost compact danger"
                disabled={busy}
                onClick={() => void runAction(onDecline)}
              >
                Decline permanently
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="dapp-notify-actions">
          {notification.silent && onAllow ? (
            <button
              type="button"
              className="ghost compact"
              disabled={busy}
              onClick={() => void runAction(onAllow)}
            >
              Unmute
            </button>
          ) : null}
          {!notification.silent && onMute ? (
            <button
              type="button"
              className="ghost compact"
              disabled={busy}
              onClick={() => void runAction(onMute)}
            >
              Mute
            </button>
          ) : null}
          {onUnsubscribe ? (
            <button
              type="button"
              className="ghost compact danger"
              disabled={busy}
              onClick={() => void runAction(onUnsubscribe)}
            >
              Unsubscribe
            </button>
          ) : null}
          {onDelete ? (
            <button
              type="button"
              className="ghost compact"
              disabled={busy}
              onClick={() => void runAction(onDelete)}
            >
              Delete
            </button>
          ) : null}
        </div>
      )}

      {actionError ? (
        <p className="hint err" role="alert">
          {actionError}
        </p>
      ) : null}
    </article>
  );
}
