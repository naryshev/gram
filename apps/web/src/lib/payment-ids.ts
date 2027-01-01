import {
  parseHederaTransactionId,
  transactionIdsEqual,
  type ParsedTransactionId,
} from "@gram/ledger";
import { parseAccountId } from "./account.js";
import { MAX_TINYBARS } from "./hbar.js";

export type PaymentNetwork = "mainnet";

export type PaymentUiStatus =
  | "sending"
  | "pending"
  | "confirming"
  | "confirmed"
  | "failed"
  | "unverified"
  | "rejected"
  | "uncertain";

export function parsePaymentAccount(raw: string): string {
  const parsed = parseAccountId(raw);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.accountId;
}

export function parsePaymentTransactionId(raw: string): ParsedTransactionId {
  try {
    return parseHederaTransactionId(raw);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Invalid transaction ID.";
    throw new Error(message);
  }
}

export function paymentTransactionIdsEqual(left: string, right: string): boolean {
  return transactionIdsEqual(left, right);
}

/**
 * Amounts travel as integer tinybars. JSON numbers must be safe integers;
 * strings must be canonical positive integers within Hedera supply.
 */
export function parseTinybarsAmount(raw: unknown): bigint {
  if (typeof raw === "bigint") {
    if (raw <= 0n) throw new Error("Enter an HBAR amount greater than zero.");
    if (raw > MAX_TINYBARS) throw new Error("That HBAR amount is above the Hedera supply.");
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new Error("HBAR amounts must be safe integer tinybars.");
    }
    return parseTinybarsAmount(BigInt(raw));
  }
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
    return parseTinybarsAmount(BigInt(raw));
  }
  throw new Error("HBAR amounts must be safe integer tinybars.");
}

export function parsePaymentNetwork(raw: unknown): PaymentNetwork {
  if (raw === undefined || raw === null || raw === "mainnet") return "mainnet";
  throw new Error("Gram payments are Hedera mainnet only.");
}

/** Hedera maximum transaction valid duration. Frozen payments set this explicitly. */
export const PAYMENT_VALID_DURATION_SECONDS = 180;
export const PAYMENT_VALID_DURATION_MS = PAYMENT_VALID_DURATION_SECONDS * 1000;
export const PAYMENT_EXPIRY_MARGIN_MS = 30_000;
/** Mirror indexing lag included in payment expiry and the recent-transfer lookback. */
export const PAYMENT_MIRROR_LAG_MS = 5 * 60_000;
/**
 * Validity window plus the full mirror-lag allowance plus margin.
 * Orphan expiry and the recent-transfer prompt share this so they cannot drift.
 */
export const PAYMENT_ORPHAN_FAIL_MS =
  PAYMENT_VALID_DURATION_MS + PAYMENT_MIRROR_LAG_MS + PAYMENT_EXPIRY_MARGIN_MS;
/** At least as long as the orphan fail time, so a new send before that always prompts. */
export const PAYMENT_RECENT_TRANSFER_LOOKBACK_MS = PAYMENT_ORPHAN_FAIL_MS;

export const PAYMENT_ORPHAN_UNCERTAIN_MESSAGE =
  "Payment may not have gone through. Check before resending.";
/** Keep looking up an uncertain payment until the mirror answers, or for this long. */
export const PAYMENT_UNCERTAIN_RETENTION_MS = 24 * 60 * 60 * 1000;

export function paymentUncertainConfirmMessage(amountHbar?: string): string {
  if (!amountHbar) return "An earlier payment may have gone through, send again?";
  return `An earlier payment of ${amountHbar} HBAR may have gone through, send again?`;
}

export const PAYMENT_RESEND_CONFIRM = "payment_resend_confirm";

export function paymentResendConfirmMessage(amountHbar: string): string {
  return `You may have already sent HBAR to this person. A recent transfer of ${amountHbar} HBAR was found, and the amount may differ. Send again?`;
}

export const PAYMENT_RECENT_CHECK_FAILED_MESSAGE =
  "Couldn't check for recent transfers. You may have already sent HBAR to this person. Send again?";

export function sameThreadKeepsConfirmed(priorThread: string | null, thread: string): boolean {
  return !priorThread || priorThread === thread;
}

export function paymentValidStartMs(transactionId: string): number {
  const parsed = parsePaymentTransactionId(transactionId);
  return Number(parsed.seconds) * 1000;
}

export function paymentMayHaveExpired(transactionId: string, now = Date.now()): boolean {
  return now > paymentValidStartMs(transactionId) + PAYMENT_VALID_DURATION_MS + PAYMENT_EXPIRY_MARGIN_MS;
}

export function paymentOrphanMayHaveFailed(transactionId: string, now = Date.now()): boolean {
  return now > paymentValidStartMs(transactionId) + PAYMENT_ORPHAN_FAIL_MS;
}

export function hashscanTransactionUrl(transactionId: string): string {
  const parsed = parsePaymentTransactionId(transactionId);
  return `https://hashscan.io/mainnet/transaction/${parsed.sdkId}`;
}
