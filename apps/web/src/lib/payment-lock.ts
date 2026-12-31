const fallbackHeld = new Set<string>();

function lockName(accountId: string, peer: string): string {
  return `gram-pay:${accountId}:${peer}`;
}

function fallbackKey(accountId: string, peer: string): string {
  return `gram-pay-lock:${accountId}:${peer}`;
}

/**
 * Exclusive send lock for one account and peer. Uses the Web Locks API when it
 * exists. Without it, a second concurrent send is refused instead of allowed.
 */
export async function withPaymentSendLock<T>(
  accountId: string,
  peer: string,
  work: () => Promise<T>,
): Promise<T> {
  const name = lockName(accountId, peer);
  const locks = globalThis.navigator?.locks;
  if (locks?.request) {
    return locks.request(name, { mode: "exclusive" }, () => work());
  }
  const key = fallbackKey(accountId, peer);
  if (fallbackHeld.has(name) || localStorage.getItem(key)) {
    throw new Error("A payment is already in progress.");
  }
  fallbackHeld.add(name);
  localStorage.setItem(key, "1");
  try {
    return await work();
  } finally {
    fallbackHeld.delete(name);
    localStorage.removeItem(key);
  }
}
