import type { MirrorClient, MirrorTransaction } from "./mirror.js";
import { mapMirrorPaymentResult } from "./payment-errors.js";
import { parsePaymentTransactionId } from "./payment-ids.js";
import { verifyPaymentClaim, type PaymentClaim, type PaymentVerifyResult } from "./payment-verify.js";

export const PAYMENT_CONFIRM_TIMEOUT_MS = 45_000;
export const PAYMENT_CONFIRM_BACKGROUND_MS = 180_000;
export const PAYMENT_POLL_INITIAL_MS = 400;
export const PAYMENT_POLL_MAX_MS = 4_000;

export interface ConfirmPaymentOptions {
  mirror: MirrorClient;
  claim: PaymentClaim;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollPaymentConfirmation(
  options: ConfirmPaymentOptions,
): Promise<PaymentVerifyResult> {
  const timeoutMs = options.timeoutMs ?? PAYMENT_CONFIRM_TIMEOUT_MS;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const started = now();
  let delay = PAYMENT_POLL_INITIAL_MS;
  const tx = parsePaymentTransactionId(options.claim.transactionId);

  while (now() - started <= timeoutMs) {
    if (options.signal?.aborted) {
      return { status: "pending", reason: "Payment confirmation was interrupted." };
    }
    let receipt: MirrorTransaction | null = null;
    try {
      receipt = await options.mirror.getTransaction(tx.sdkId);
    } catch {
      receipt = null;
    }
    const verified = verifyPaymentClaim(options.claim, receipt);
    if (verified.status === "confirmed" || verified.status === "unverified" || verified.status === "failed") {
      return verified;
    }
    if (receipt?.result) {
      const mapped = mapMirrorPaymentResult(receipt.result);
      if (mapped.kind !== "pending" && mapped.kind !== "success") {
        return { status: "failed", reason: mapped.message ?? `The HBAR transfer failed (${receipt.result}).` };
      }
    }
    const remaining = timeoutMs - (now() - started);
    if (remaining <= 0) break;
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, PAYMENT_POLL_MAX_MS);
  }
  return { status: "pending", reason: "Still confirming this payment on the Hedera mirror node." };
}

export function watchPaymentResume(onResume: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const onVisible = () => {
    if (document.visibilityState === "visible") onResume();
  };
  const onFocus = () => onResume();
  document.addEventListener("visibilitychange", onVisible);
  if (typeof window !== "undefined") {
    window.addEventListener("focus", onFocus);
    window.addEventListener("pageshow", onFocus);
  }
  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pageshow", onFocus);
    }
  };
}
