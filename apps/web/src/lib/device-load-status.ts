const failed = new Set<string>();
const listeners = new Set<() => void>();

export function setDeviceLoadFailed(accountId: string, value: boolean): void {
  if (failed.has(accountId) === value) return;
  if (value) failed.add(accountId);
  else failed.delete(accountId);
  for (const listener of listeners) listener();
}

export function isDeviceLoadFailed(accountId: string): boolean {
  return failed.has(accountId);
}

export function subscribeDeviceLoadStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
