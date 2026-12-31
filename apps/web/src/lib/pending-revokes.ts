import type { AccountId } from "@gram/protocol";

export interface PendingRevokeItem {
  accountId: AccountId;
  deviceId: string;
  envelope: string;
  queuedAt: string;
}

const KEY = "gram-pending-revokes-v1";

function readAll(): PendingRevokeItem[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PendingRevokeItem[]) : [];
  } catch {
    return [];
  }
}

function writeAll(items: PendingRevokeItem[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

export function enqueuePendingRevoke(item: PendingRevokeItem): void {
  const all = readAll().filter(
    (entry) => !(entry.accountId === item.accountId && entry.deviceId === item.deviceId),
  );
  all.push(item);
  writeAll(all);
}

export function pendingRevokesFor(accountId: AccountId): PendingRevokeItem[] {
  return readAll().filter((entry) => entry.accountId === accountId);
}

export function removePendingRevoke(accountId: AccountId, deviceId: string): void {
  writeAll(
    readAll().filter((entry) => !(entry.accountId === accountId && entry.deviceId === deviceId)),
  );
}
