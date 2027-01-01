const failed = new Set<string>();
const unverifiedRevocations = new Map<string, string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function setDeviceLoadFailed(accountId: string, value: boolean): void {
  const changed = failed.has(accountId) !== value || (!value && unverifiedRevocations.has(accountId));
  if (value) failed.add(accountId);
  else {
    failed.delete(accountId);
    unverifiedRevocations.delete(accountId);
  }
  if (changed) emit();
}

export function clearDeviceLoadFailedOnly(accountId: string): void {
  if (failed.delete(accountId)) emit();
}

export function setUnverifiedDeviceRevocation(accountId: string, deviceId: string | null): void {
  if (deviceId === null) {
    if (unverifiedRevocations.delete(accountId)) emit();
    return;
  }
  if (unverifiedRevocations.get(accountId) === deviceId) return;
  unverifiedRevocations.set(accountId, deviceId);
  emit();
}

export function getUnverifiedDeviceRevocation(accountId: string): string | null {
  return unverifiedRevocations.get(accountId) ?? null;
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
