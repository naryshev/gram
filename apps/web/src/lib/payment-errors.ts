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

export function classifyPaymentFailure(cause: unknown): {
  kind: PaymentFailureKind;
  message: string;
} {
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (/INSUFFICIENT_PAYER_BALANCE|INSUFFICIENT_ACCOUNT_BALANCE|more than the wallet balance|Insufficient HBAR/i.test(message)) {
    return { kind: "insufficient", message: PAYMENT_INSUFFICIENT_MESSAGE };
  }
  if (/user rejected|user disapproved|rejected|declined|cancell?ed|USER_REJECT/i.test(message)) {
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
