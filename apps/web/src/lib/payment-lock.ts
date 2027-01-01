export const PAYMENT_LOCK_UNAVAILABLE_MESSAGE =
  "This browser can't send payments safely, update it. Payments need Chrome or Android WebView 69+, Firefox 96+, or Safari or iOS 15.4+, over HTTPS.";

export const PAYMENT_LOCK_DEADLINE_MS = 180_000;

let deadlineMs = PAYMENT_LOCK_DEADLINE_MS;

export function setPaymentLockDeadlineMs(ms: number): void {
  deadlineMs = ms;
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
    throw new Error(PAYMENT_LOCK_UNAVAILABLE_MESSAGE);
  }
}

/**
 * Exclusive send lock for one account and peer. The deadline aborts pre-wallet
 * work. The lock stays held until that work actually stops.
 */
export async function withPaymentSendLock<T>(
  accountId: string,
  peer: string,
  work: (lock: PaymentSendLock) => Promise<T>,
): Promise<T> {
  assertPaymentLocksAvailable();
  const locks = globalThis.navigator!.locks!;
  return locks.request(lockName(accountId, peer), { mode: "exclusive" }, async () => {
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
  });
}
