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
  const from = message.paymentFrom ?? message.from;
  const to = message.paymentTo ?? "";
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

  return (
    <div
      className={`pay-receipt pay-bubble${mine ? " me" : ""} is-${status}`}
      data-payment-status={status}
      role="group"
      aria-label={label}
    >
      <div className="pay-bubble-amount">{amount} ℏ</div>
      <div className="pay-bubble-status">
        {status === "confirmed" ? `${amount} ℏ ${mine ? "sent" : "received"} · Confirmed` : label}
      </div>
      {from ? (
        <div className="pay-bubble-parties">
          From {from}
          {to ? ` → ${to}` : ""}
        </div>
      ) : null}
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
      {status === "failed" || status === "rejected" || status === "unverified" || status === "confirming" || status === "uncertain" ? (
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
