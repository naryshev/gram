#!/usr/bin/env node
/**
 * Correspondence checks: the TLA+ model is only valid while these
 * orderings and guards still exist in the payment code.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

function read(rel) {
  return readFileSync(join(repoRoot, rel), "utf8");
}

function fail(message) {
  console.error(`SOURCE CHECK FAILED: ${message}`);
  process.exitCode = 1;
}

function sliceFunction(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  if (start < 0) {
    fail(`missing ${startMarker}`);
    return "";
  }
  const end = endMarker ? source.indexOf(endMarker, start + startMarker.length) : source.length;
  if (end < 0) {
    fail(`missing end marker ${endMarker} after ${startMarker}`);
    return source.slice(start);
  }
  return source.slice(start, end);
}

const chat = read("apps/web/src/lib/chat-service.ts");
const send = sliceFunction(chat, "async function sendHbarInternal(", "const service: ChatService");
const persistAt = Math.min(
  ...["persistPendingPayment(", "saveReplacementPayment("]
    .map((name) => send.indexOf(name))
    .filter((index) => index >= 0),
);
const walletAt = send.indexOf("current.executeTransaction(");
if (!Number.isFinite(persistAt) || persistAt < 0) {
  fail("sendHbarInternal no longer persists the pending payment");
}
if (walletAt < 0) {
  fail("sendHbarInternal no longer calls executeTransaction");
}
if (persistAt >= 0 && walletAt >= 0 && persistAt > walletAt) {
  fail("sendHbarInternal prompts the wallet before persistPendingPayment or saveReplacementPayment");
}
if (!send.includes("withPaymentSendLock(")) {
  fail("sendHbarInternal no longer takes withPaymentSendLock");
}
if (!send.includes("guardUncertainPayments(")) {
  fail("sendHbarInternal no longer calls guardUncertainPayments");
}
if (!send.includes("beforeRequest:")) {
  fail("sendHbarInternal no longer passes beforeRequest into executeTransaction");
}
if (!send.includes("getPendingPayment(current.accountId, frozen.transactionId)")) {
  fail("sendHbarInternal no longer re-reads the pending row before the wallet request");
}

const retry = sliceFunction(chat, "async retryPayment(", "dismissPayment(");
if (!retry.includes("PAYMENT_RESEND_CONFIRM") || !retry.includes("paymentMayHaveExpired")) {
  fail("retryPayment no longer requires a resend confirm for an expired missing payment");
}

const guard = sliceFunction(chat, "async function guardUncertainPayments(", "async function sendHbarInternal(");
if (!guard.includes("PAYMENT_RESEND_CONFIRM") || !guard.includes("confirmResend")) {
  fail("guardUncertainPayments no longer gates an unresolved payment behind confirmResend");
}
if (!guard.includes("verifyPaymentClaim(") || !guard.includes('verified.status === "confirmed"')) {
  fail("guardUncertainPayments no longer confirms only after verifyPaymentClaim");
}

const finalize = sliceFunction(chat, "async function finalizeConfirmedPayment(", "async function resumePendingPaymentsInternal(");
if (!finalize.includes("markPaymentConfirmed") && !finalize.includes("noteOutgoingPaymentConfirmed")) {
  fail("finalizeConfirmedPayment no longer records the confirmed payment");
}

const dialog = read("apps/web/src/components/PaymentResendDialog.tsx");
if (!dialog.includes('value="cancel"') || !dialog.includes("autoFocus")) {
  fail("PaymentResendDialog no longer defaults focus to Cancel");
}

const chats = read("apps/web/src/pages/ChatsPage.tsx");
if (!chats.includes("resendResolveRef.current?.(false)")) {
  fail("ChatsPage resend dialog close no longer resolves Cancel");
}
if (!chats.includes("confirmResend: true")) {
  fail("ChatsPage no longer waits for confirmResend before sending again");
}

const verify = read("apps/web/src/lib/payment-verify.ts");
if (!verify.includes("paymentMatchesTransfer(") || !verify.includes('receipt.result !== "SUCCESS"')) {
  fail("verifyPaymentClaim no longer requires a matching SUCCESS receipt");
}

const hcs = read("apps/web/src/lib/hcs.ts");
if (!hcs.includes('transaction.result !== "SUCCESS"')) {
  fail("paymentMatchesTransfer no longer requires SUCCESS");
}

const pending = read("apps/web/src/lib/payment-pending.ts");
const mark = sliceFunction(pending, "export function markPaymentConfirmed(", "const RECENT_PAYMENT_KEY");
if (!mark.includes("if (existing)") || !mark.includes("return false")) {
  fail("markPaymentConfirmed is no longer idempotent");
}

const lock = read("apps/web/src/lib/payment-lock.ts");
if (!lock.includes('mode: "exclusive"') || !lock.includes("gram-pay:")) {
  fail("withPaymentSendLock is no longer an exclusive gram-pay lock");
}

const wallet = read("apps/web/src/adapters/wallet-connect.ts");
if (!wallet.includes("options?.beforeRequest?.()")) {
  fail("wallet-connect executeTransaction no longer runs beforeRequest before signAndExecuteTransaction");
}

if (process.exitCode) {
  process.exit(process.exitCode);
}
console.log("SOURCE CHECK PASSED: payment send, persist, resend, confirm, and lock guards match the model.");
