export const PAYMENT_LOCK_UNAVAILABLE_MESSAGE =
  "This browser can't send payments safely, update it";

export const PAYMENT_LOCK_DEADLINE_MS = 180_000;

function lockName(accountId: string, peer: string): string {
  return `gram-pay:${accountId}:${peer}`;
}

/**
 * Exclusive send lock for one account and peer. Without the Web Locks API the
 * send is refused. The lock callback is bounded by an overall deadline.
 */
export async function withPaymentSendLock<T>(
  accountId: string,
  peer: string,
  work: () => Promise<T>,
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request) {
    throw new Error(PAYMENT_LOCK_UNAVAILABLE_MESSAGE);
  }
  return locks.request(lockName(accountId, peer), { mode: "exclusive" }, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Payment send timed out.")), PAYMENT_LOCK_DEADLINE_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
}
