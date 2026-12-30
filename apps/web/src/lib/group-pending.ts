import { parseAccountId } from "./account.js";

/**
 * Members an admin invited to a group whose devices have not published a KeyPackage yet.
 * Primary source of truth is the server (GET /v1/conversations pendingMembers +
 * POST/DELETE/complete /v1/conversations/:id/pending). Per-account localStorage
 * (`gram-group-pending-members:<accountId>`) serves as an offline fallback and caches
 * local-only invites until they sync up.
 */
const LEGACY_PENDING_KEY = "gram-group-pending-members";
const PENDING_KEY_PREFIX = "gram-group-pending-members:";

export interface PendingGroupMember {
  accountId: string;
  invitedAt: string;
  invitedBy?: string;
  /** True when created offline / before server ack; synced up on next server reconciliation. */
  localOnly?: boolean;
}

type PendingByGroup = Record<string, PendingGroupMember[]>;

export function pendingGroupMembersStorageKey(accountId: string): string {
  return `${PENDING_KEY_PREFIX}${accountId}`;
}

function sanitizeList(raw: unknown): PendingGroupMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PendingGroupMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Partial<PendingGroupMember>;
    if (typeof record.accountId !== "string" || !parseAccountId(record.accountId).ok) continue;
    if (seen.has(record.accountId)) continue;
    seen.add(record.accountId);
    out.push({
      accountId: record.accountId,
      invitedAt: typeof record.invitedAt === "string" ? record.invitedAt : new Date().toISOString(),
      ...(typeof record.invitedBy === "string" && parseAccountId(record.invitedBy).ok
        ? { invitedBy: record.invitedBy }
        : {}),
      ...(record.localOnly ? { localOnly: true } : {}),
    });
  }
  return out;
}

/**
 * Safely migrate ONLY `accountId`'s slice from the pre-namespaced shared key
 * `gram-group-pending-members`, never importing another account's entries.
 */
function migrateLegacyForAccount(accountId: string): PendingByGroup | null {
  try {
    const raw = localStorage.getItem(LEGACY_PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const all = parsed as Record<string, unknown>;
    const own = all[accountId];
    if (!own || typeof own !== "object" || Array.isArray(own)) return null;
    const migrated: PendingByGroup = {};
    for (const [groupId, list] of Object.entries(own as Record<string, unknown>)) {
      const clean = sanitizeList(list).map((item) => ({ ...item, localOnly: true }));
      if (clean.length > 0) migrated[groupId] = clean;
    }
    delete all[accountId];
    if (Object.keys(all).length === 0) {
      localStorage.removeItem(LEGACY_PENDING_KEY);
    } else {
      localStorage.setItem(LEGACY_PENDING_KEY, JSON.stringify(all));
    }
    return migrated;
  } catch {
    return null;
  }
}

function readAccountPending(accountId: string): PendingByGroup {
  const key = pendingGroupMembersStorageKey(accountId);
  try {
    const raw = localStorage.getItem(key);
    const base: PendingByGroup = {};
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [groupId, list] of Object.entries(parsed as Record<string, unknown>)) {
          const clean = sanitizeList(list);
          if (clean.length > 0) base[groupId] = clean;
        }
      }
    }
    const legacy = migrateLegacyForAccount(accountId);
    if (legacy) {
      for (const [groupId, list] of Object.entries(legacy)) {
        const existing = base[groupId] ?? [];
        const existingIds = new Set(existing.map((item) => item.accountId));
        const merged = [...existing, ...list.filter((item) => !existingIds.has(item.accountId))];
        if (merged.length > 0) base[groupId] = merged;
      }
      writeAccountPending(accountId, base);
    }
    return base;
  } catch {
    return {};
  }
}

function writeAccountPending(accountId: string, own: PendingByGroup): void {
  const key = pendingGroupMembersStorageKey(accountId);
  try {
    if (Object.keys(own).length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(own));
    }
  } catch {
    // Ignore quota errors; the invite can be retried by the admin.
  }
}

export function readPendingGroupMembers(accountId: string, groupId: string): PendingGroupMember[] {
  return readAccountPending(accountId)[groupId] ?? [];
}

export function readAllPendingGroupMembers(accountId: string): PendingByGroup {
  return readAccountPending(accountId);
}

export function addPendingGroupMember(
  accountId: string,
  groupId: string,
  member: string,
  options?: { localOnly?: boolean; invitedBy?: string; invitedAt?: string },
): void {
  if (!parseAccountId(member).ok) return;
  const own = readAccountPending(accountId);
  const list = own[groupId] ?? [];
  const idx = list.findIndex((item) => item.accountId === member);
  const entry: PendingGroupMember = {
    accountId: member,
    invitedAt: options?.invitedAt ?? new Date().toISOString(),
    ...(options?.invitedBy && parseAccountId(options.invitedBy).ok
      ? { invitedBy: options.invitedBy }
      : {}),
    ...(options?.localOnly ? { localOnly: true } : {}),
  };
  if (idx === -1) {
    own[groupId] = [...list, entry];
  } else {
    const next = [...list];
    next[idx] = { ...list[idx]!, ...entry, ...(options?.localOnly === false ? { localOnly: undefined } : {}) };
    if (!next[idx]!.localOnly) delete next[idx]!.localOnly;
    own[groupId] = next;
  }
  writeAccountPending(accountId, own);
}

export function markPendingGroupMemberSynced(
  accountId: string,
  groupId: string,
  member: string,
  invitedBy?: string,
  invitedAt?: string,
): void {
  addPendingGroupMember(accountId, groupId, member, {
    localOnly: false,
    invitedBy,
    invitedAt,
  });
}

export function removePendingGroupMember(accountId: string, groupId: string, member: string): void {
  const own = readAccountPending(accountId);
  const existing = own[groupId];
  if (!existing) return;
  const list = existing.filter((item) => item.accountId !== member);
  if (list.length > 0) own[groupId] = list;
  else delete own[groupId];
  writeAccountPending(accountId, own);
}

export function clearPendingGroupForAccount(accountId: string, groupId: string): void {
  const own = readAccountPending(accountId);
  if (!(groupId in own)) return;
  delete own[groupId];
  writeAccountPending(accountId, own);
}

/**
 * Reconcile local offline pending entries with the server's authoritative `pendingMembers`
 * and current `members` for a group. Returns local-only account IDs that should be synced
 * up to the server.
 */
export function reconcileLocalPendingGroupMembers(
  accountId: string,
  groupId: string,
  serverPending: readonly PendingGroupMember[],
  currentMembers: readonly string[],
): { toSyncUp: string[] } {
  const memberSet = new Set(currentMembers);
  const serverByAccount = new Map<string, PendingGroupMember>();
  for (const item of serverPending) {
    if (!parseAccountId(item.accountId).ok) continue;
    if (memberSet.has(item.accountId)) continue;
    serverByAccount.set(item.accountId, {
      accountId: item.accountId,
      invitedAt: item.invitedAt,
      ...(item.invitedBy ? { invitedBy: item.invitedBy } : {}),
    });
  }

  const own = readAccountPending(accountId);
  const local = own[groupId] ?? [];
  const toSyncUp: string[] = [];
  const merged = new Map<string, PendingGroupMember>(serverByAccount);

  for (const item of local) {
    if (memberSet.has(item.accountId)) continue;
    if (serverByAccount.has(item.accountId)) continue;
    if (item.localOnly) {
      merged.set(item.accountId, item);
      toSyncUp.push(item.accountId);
    }
    // Non-localOnly entries missing from server were completed or cancelled elsewhere: drop.
  }

  const nextList = [...merged.values()];
  if (nextList.length > 0) own[groupId] = nextList;
  else delete own[groupId];
  writeAccountPending(accountId, own);
  return { toSyncUp };
}

export const PENDING_INVITE_STATUS = "Invited — joins when they next open Gram";
