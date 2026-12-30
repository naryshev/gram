const NOTIFY_KEY = "gram-thread-notifications";

export function notificationsStorageKey(accountId: string): string {
  return `${NOTIFY_KEY}:${accountId}`;
}

function readMap(accountId: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(notificationsStorageKey(accountId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const next: Record<string, boolean> = {};
    for (const [threadId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") next[threadId] = value;
    }
    return next;
  } catch {
    return {};
  }
}

export function notificationsEnabled(accountId: string, threadId: string): boolean {
  const stored = readMap(accountId)[threadId];
  return stored !== false;
}

export function setNotificationsEnabled(
  accountId: string,
  threadId: string,
  enabled: boolean,
): void {
  const next = { ...readMap(accountId), [threadId]: enabled };
  try {
    localStorage.setItem(notificationsStorageKey(accountId), JSON.stringify(next));
  } catch {
    // Ignore quota / privacy errors; the in-memory toggle still applies for this view.
  }
}
