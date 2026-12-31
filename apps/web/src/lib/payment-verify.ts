import type { MirrorTransaction } from "./mirror.js";
import { paymentMatchesTransfer } from "./hcs.js";
import {
  parsePaymentAccount,
  parsePaymentNetwork,
  parsePaymentTransactionId,
  parseTinybarsAmount,
  paymentTransactionIdsEqual,
} from "./payment-ids.js";

export interface PaymentClaim {
  transactionId: string;
  tinybars: unknown;
  from: string;
  to: string;
  network?: unknown;
  /** Sender-provided status is ignored. Recipients always re-verify. */
  status?: unknown;
}

export type PaymentVerifyResult =
  | { status: "confirmed"; receipt: MirrorTransaction }
  | { status: "pending"; reason: string }
  | { status: "unverified"; reason: string }
  | { status: "failed"; reason: string };

export function verifyPaymentClaim(
  claim: PaymentClaim,
  receipt: MirrorTransaction | null,
): PaymentVerifyResult {
  let tx;
  let from: string;
  let to: string;
  let tinybars: bigint;
  try {
    tx = parsePaymentTransactionId(claim.transactionId);
    from = parsePaymentAccount(claim.from);
    to = parsePaymentAccount(claim.to);
    tinybars = parseTinybarsAmount(claim.tinybars);
    parsePaymentNetwork(claim.network);
  } catch (cause) {
    return {
      status: "failed",
      reason: cause instanceof Error ? cause.message : "Payment claim is malformed.",
    };
  }
  if (from === to) {
    return { status: "failed", reason: "Payment sender and receiver must be different accounts." };
  }
  if (!receipt) {
    return { status: "pending", reason: "Mirror node has not confirmed this payment yet." };
  }
  if (receipt.transactionId && !paymentTransactionIdsEqual(receipt.transactionId, tx.sdkId)) {
    return { status: "unverified", reason: "Mirror transaction ID does not match the payment claim." };
  }
  if (receipt.result && receipt.result !== "SUCCESS") {
    return { status: "failed", reason: `The HBAR transfer failed (${receipt.result}).` };
  }
  if (!paymentMatchesTransfer(receipt, from, to, tinybars)) {
    return {
      status: "unverified",
      reason: "Mirror transfers do not match the claimed sender, receiver, and amount.",
    };
  }
  return { status: "confirmed", receipt };
}
