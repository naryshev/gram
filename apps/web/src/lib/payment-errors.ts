export const PAYMENT_REJECTED_MESSAGE =
  "The payment was rejected in the wallet. You can retry or dismiss it.";
export const PAYMENT_INSUFFICIENT_MESSAGE =
  "Insufficient HBAR balance for this payment. Add funds, then retry or dismiss.";
export const PAYMENT_TIMEOUT_MESSAGE =
  "Still confirming this payment. Gram will keep checking the Hedera mirror node.";
export const PAYMENT_NETWORK_MESSAGE =
  "The wallet relay or network dropped before the payment finished. Retry or dismiss, or wait if the transfer already left your wallet.";
export const PAYMENT_WALLET_NOT_RESPONDING_MESSAGE = "Wallet not responding, reopen HashPack";
export const PAYMENT_UNKNOWN_MESSAGE =
  "The payment status is unknown. Gram is still confirming it on the mirror node.";

export type PaymentFailureKind =
  | "rejected"
  | "insufficient"
  | "timeout"
  | "network"
  | "wallet_not_responding"
  | "unknown";

export type PaymentOutcome = "unsent" | "uncertain";

export const PAYMENT_NOT_SENT_MESSAGE = "Payment NOT sent";
export const PAYMENT_MAY_HAVE_BEEN_SENT_MESSAGE = "Payment may have been sent. Checking…";

export function paymentOutcomeOf(cause: unknown): PaymentOutcome | undefined {
  if (!cause || typeof cause !== "object") return undefined;
  const outcome = (cause as { paymentOutcome?: unknown }).paymentOutcome;
  if (outcome === "unsent" || outcome === "uncertain") return outcome;
  return undefined;
}

export function withPaymentOutcome(message: string, outcome: PaymentOutcome, extra?: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { paymentOutcome: outcome, ...extra });
}

export function formatPaymentUiError(cause: unknown, fallback: string): string {
  const outcome = paymentOutcomeOf(cause);
  const display =
    cause && typeof cause === "object" && typeof (cause as { paymentUiMessage?: unknown }).paymentUiMessage === "string"
      ? (cause as { paymentUiMessage: string }).paymentUiMessage
      : undefined;
  if (display) return display;
  const failure = cause && typeof cause === "object" ? (cause as { paymentFailure?: unknown }).paymentFailure : undefined;
  if (failure === "payment_resend_confirm") {
    return `${PAYMENT_NOT_SENT_MESSAGE}. Payment was not sent again.`;
  }
  if (outcome === "uncertain" || !outcome) return PAYMENT_MAY_HAVE_BEEN_SENT_MESSAGE;
  const message = cause instanceof Error ? cause.message : fallback;
  return message.startsWith(PAYMENT_NOT_SENT_MESSAGE) ? message : `${PAYMENT_NOT_SENT_MESSAGE}. ${message}`;
}

/** WalletConnect / EIP-1193 user rejection. Other wording is not a definitive reject. */
export function definitiveWalletRejectCode(cause: unknown): 4001 | 5000 | undefined {
  if (!cause || typeof cause !== "object") return undefined;
  const code = (cause as { code?: unknown }).code;
  if (code === 4001 || code === 5000) return code;
  return undefined;
}

export function classifyPaymentFailure(cause: unknown): {
  kind: PaymentFailureKind;
  message: string;
} {
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (/INSUFFICIENT_PAYER_BALANCE|INSUFFICIENT_ACCOUNT_BALANCE|more than the wallet balance|Insufficient HBAR/i.test(message)) {
    return { kind: "insufficient", message: PAYMENT_INSUFFICIENT_MESSAGE };
  }
  if (definitiveWalletRejectCode(cause)) {
    return { kind: "rejected", message: PAYMENT_REJECTED_MESSAGE };
  }
  if (/timed? ?out|timeout|did not respond|still confirming/i.test(message)) {
    return { kind: "timeout", message: PAYMENT_TIMEOUT_MESSAGE };
  }
  if (/wallet not responding|ping request expired|no acknowledgement|reopen HashPack/i.test(message)) {
    return { kind: "wallet_not_responding", message: PAYMENT_WALLET_NOT_RESPONDING_MESSAGE };
  }
  if (/relay|network|Load failed|Failed to fetch|WalletConnect|session/i.test(message)) {
    return { kind: "network", message: PAYMENT_NETWORK_MESSAGE };
  }
  if (message.trim().length > 0) return { kind: "unknown", message };
  return { kind: "unknown", message: PAYMENT_UNKNOWN_MESSAGE };
}

export function mapMirrorPaymentResult(result: string | null | undefined): {
  kind: PaymentFailureKind | "success" | "pending";
  message: string | null;
} {
  if (!result) return { kind: "pending", message: null };
  if (result === "SUCCESS") return { kind: "success", message: null };
  if (result === "INSUFFICIENT_PAYER_BALANCE" || result === "INSUFFICIENT_ACCOUNT_BALANCE") {
    return { kind: "insufficient", message: PAYMENT_INSUFFICIENT_MESSAGE };
  }
  return { kind: "unknown", message: `The HBAR transfer failed (${result}).` };
}
