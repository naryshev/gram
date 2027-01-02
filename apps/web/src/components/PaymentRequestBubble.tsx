import type { ResolvedPaymentRequest } from "../lib/payment-request.js";
import { hashscanTransactionUrl } from "../lib/payment-ids.js";

export function PaymentRequestBubble({
  request,
  mine,
  busy = false,
  onPay,
  onDecline,
  onCancel,
}: {
  request: ResolvedPaymentRequest;
  mine: boolean;
  busy?: boolean;
  onPay?: (request: ResolvedPaymentRequest) => void;
  onDecline?: (request: ResolvedPaymentRequest) => void;
  onCancel?: (request: ResolvedPaymentRequest) => void;
}) {
  const { amount, status, transactionId } = request;
  let hashscan: string | null = null;
  if (transactionId) {
    try {
      hashscan = hashscanTransactionUrl(transactionId);
    } catch {
      hashscan = null;
    }
  }

  const statusText =
    status === "paid"
      ? "Paid"
      : status === "declined"
        ? "Declined"
        : status === "canceled"
          ? "Canceled"
          : mine
            ? "Waiting for payment"
            : "Payment requested";

  const ariaLabel = `Payment request for ${amount} ℏ · ${statusText}`;

  return (
    <div
      className={`pay-receipt pay-bubble pay-request-bubble${mine ? " me" : ""} is-req-${status}`}
      data-request-status={status}
      role="group"
      aria-label={ariaLabel}
    >
      <div className="pay-bubble-eyebrow">
        <span className="pay-bubble-mark" aria-hidden="true">ℏ</span>
        <span>{mine ? "You requested" : "Payment request"}</span>
      </div>
      <div className="pay-bubble-amount">{amount} ℏ</div>
      <div className="pay-bubble-status">
        <span
          className={`pay-status-dot${status === "paid" ? " is-ok" : status === "open" ? " is-pending" : " is-muted"}`}
          aria-hidden="true"
        />
        <span>{statusText}</span>
      </div>

      {status === "paid" && hashscan ? (
        <a className="pay-bubble-link" href={hashscan} target="_blank" rel="noreferrer">
          View on HashScan
        </a>
      ) : null}

      {status === "open" && !mine && (onPay || onDecline) ? (
        <div className="pay-request-actions">
          {onPay ? (
            <button
              type="button"
              className="btn compact pay-req-pay"
              disabled={busy}
              onClick={() => onPay(request)}
            >
              Pay
            </button>
          ) : null}
          {onDecline ? (
            <button
              type="button"
              className="ghost compact pay-req-decline"
              disabled={busy}
              onClick={() => onDecline(request)}
            >
              Decline
            </button>
          ) : null}
        </div>
      ) : null}

      {status === "open" && mine && onCancel ? (
        <div className="pay-request-actions">
          <button
            type="button"
            className="ghost compact pay-req-cancel"
            disabled={busy}
            onClick={() => onCancel(request)}
          >
            Cancel request
          </button>
        </div>
      ) : null}
    </div>
  );
}
