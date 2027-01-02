import type { ChatBubble } from "../lib/chat-service.js";
import { hashscanTransactionUrl } from "../lib/payment-ids.js";
import { paymentReceiptCopy } from "./ThreadInspector.js";

export function PaymentBubble({
  message,
  mine,
  onRetry,
  onDismiss,
}: {
  message: ChatBubble;
  mine: boolean;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  const status = message.paymentStatus ?? "unverified";
  const amount = message.amount ?? "";
  const txId = message.transactionId;
  let hashscan = message.hashscanUrl ?? null;
  if (!hashscan && txId) {
    try {
      hashscan = hashscanTransactionUrl(txId);
    } catch {
      hashscan = null;
    }
  }

  const label =
    status === "sending"
      ? "Sending payment…"
      : status === "confirming" || status === "pending"
        ? "Still confirming"
        : status === "unverified"
          ? "Unverified payment"
          : status === "uncertain"
            ? "Payment may not have gone through"
            : status === "failed" || status === "rejected"
              ? "Payment failed"
              : paymentReceiptCopy(amount, mine);

  const statusLine =
    status === "confirmed"
      ? `${mine ? "Sent" : "Received"} · Confirmed`
      : label;

  const isFailed = status === "failed" || status === "rejected" || status === "unverified";
  const isPending = status === "sending" || status === "pending" || status === "confirming";
  const showActions =
    status === "failed" ||
    status === "rejected" ||
    status === "unverified" ||
    status === "confirming" ||
    status === "uncertain";

  return (
    <div
      className={`pay-receipt pay-bubble${mine ? " me" : ""} is-${status}`}
      data-payment-status={status}
      role="group"
      aria-label={label}
    >
      <div className="pay-bubble-eyebrow">
        <span className="pay-bubble-mark" aria-hidden="true">ℏ</span>
        <span>HBAR Payment</span>
      </div>
      <div className="pay-bubble-amount">{amount} ℏ</div>
      <div className="pay-bubble-status">
        <span
          className={`pay-status-dot${status === "confirmed" ? " is-ok" : isFailed ? " is-err" : isPending ? " is-pending" : ""}`}
          aria-hidden="true"
        />
        <span>{statusLine}</span>
      </div>
      {hashscan && txId ? (
        <a className="pay-bubble-link" href={hashscan} target="_blank" rel="noreferrer">
          View on HashScan
        </a>
      ) : null}
      {message.paymentAdvisory && status !== "confirmed" ? (
        <p className="pay-bubble-advisory" role="status">
          {message.paymentAdvisory}
        </p>
      ) : null}
      {message.paymentError && status !== "confirmed" ? (
        <p className="pay-bubble-error" role="status">
          {message.paymentError}
        </p>
      ) : null}
      {showActions && (onRetry || onDismiss) ? (
        <div className="pay-bubble-actions">
          {onRetry ? (
            <button
              type="button"
              className="ghost compact"
              disabled={status === "confirming" || message.paymentRetryable === false}
              onClick={onRetry}
            >
              Retry
            </button>
          ) : null}
          {onDismiss ? (
            <button type="button" className="ghost compact" onClick={onDismiss}>
              Dismiss
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
