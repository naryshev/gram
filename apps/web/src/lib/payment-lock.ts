import { withPaymentOutcome } from "./payment-errors.js";

export const PAYMENT_LOCK_UNAVAILABLE_MESSAGE =
  "This browser can't send payments safely, update it. Payments need Chrome or Android WebView 69+, Firefox 96+, or Safari or iOS 15.4+, over HTTPS.";

export const PAYMENT_LOCK_DEADLINE_MS = 180_000;
export const PAYMENT_LOCK_WAIT_MS = 45_000;
export const PAYMENT_LOCK_BUSY_MESSAGE =
  "A payment to this person is still confirming. Try again in a moment.";

let deadlineMs = PAYMENT_LOCK_DEADLINE_MS;
let lockWaitMs = PAYMENT_LOCK_WAIT_MS;

export function setPaymentLockDeadlineMs(ms: number): void {
  deadlineMs = ms;
}

export function setPaymentLockWaitMs(ms: number): void {
  lockWaitMs = ms;
}

export interface PaymentSendLock {
  signal: AbortSignal;
  /** Stop the pre-wallet deadline. The wallet request itself is not deadlined. */
  releaseDeadline: () => void;
}

function lockName(accountId: string, peer: string): string {
  return `gram-pay:${accountId}:${peer}`;
}

function assertPaymentLocksAvailable(): void {
  const locks = globalThis.navigator?.locks;
  const insecure = typeof window !== "undefined" && window.isSecureContext === false;
  if (!locks?.request || insecure) {
    throw withPaymentOutcome(PAYMENT_LOCK_UNAVAILABLE_MESSAGE, "unsent");
  }
}

/**
 * Exclusive send lock for one account and peer. The deadline aborts pre-wallet
 * work. The lock stays held until that work actually stops. A waiter that
 * cannot acquire the lock within the wait bound gets a still-confirming error.
 */
export async function withPaymentSendLock<T>(
  accountId: string,
  peer: string,
  work: (lock: PaymentSendLock) => Promise<T>,
): Promise<T> {
  assertPaymentLocksAvailable();
  const locks = globalThis.navigator!.locks!;
  const waiter = new AbortController();
  const waitTimer = setTimeout(() => waiter.abort(), lockWaitMs);
  try {
    return await locks.request(
      lockName(accountId, peer),
      { mode: "exclusive", signal: waiter.signal },
      async () => {
        clearTimeout(waitTimer);
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), deadlineMs);
        const releaseDeadline = () => {
          if (timer) clearTimeout(timer);
          timer = undefined;
        };
        try {
          return await work({ signal: controller.signal, releaseDeadline });
        } finally {
          releaseDeadline();
        }
      },
    );
  } catch (cause) {
    if (waiter.signal.aborted) throw withPaymentOutcome(PAYMENT_LOCK_BUSY_MESSAGE, "unsent");
    throw cause;
  } finally {
    clearTimeout(waitTimer);
  }
}
