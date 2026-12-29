import { parseAccountId } from "./account.js";

/**
 * Members an admin invited to a group whose devices have not published a KeyPackage yet.
 * Stored per account, so a pending invite never leaks across accounts on a shared browser.
 */
const PENDING_KEY = "gram-group-pending-members";

export interface PendingGroupMember {
  accountId: string;
  invitedAt: string;
}

type PendingByGroup = Record<string, PendingGroupMember[]>;
type PendingByAccount = Record<string, PendingByGroup>;

function readAll(): PendingByAccount {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as PendingByAccount;
  } catch {
    return {};
  }
}

function writeAll(all: PendingByAccount): void {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota errors; the invite can be retried by the admin.
  }
}

export function readPendingGroupMembers(accountId: string, groupId: string): PendingGroupMember[] {
  const list = readAll()[accountId]?.[groupId];
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item) => item && typeof item.accountId === "string" && parseAccountId(item.accountId).ok,
  );
}

export function readAllPendingGroupMembers(accountId: string): PendingByGroup {
  const own = readAll()[accountId];
  if (!own || typeof own !== "object" || Array.isArray(own)) return {};
  const out: PendingByGroup = {};
  for (const groupId of Object.keys(own)) {
    const list = readPendingGroupMembers(accountId, groupId);
    if (list.length > 0) out[groupId] = list;
  }
  return out;
}

export function addPendingGroupMember(accountId: string, groupId: string, member: string): void {
  if (!parseAccountId(member).ok) return;
  const all = readAll();
  const own = { ...(all[accountId] ?? {}) };
  const list = readPendingGroupMembers(accountId, groupId);
  if (!list.some((item) => item.accountId === member)) {
    own[groupId] = [...list, { accountId: member, invitedAt: new Date().toISOString() }];
  }
  all[accountId] = own;
  writeAll(all);
}

export function removePendingGroupMember(accountId: string, groupId: string, member: string): void {
  const all = readAll();
  const own = all[accountId];
  if (!own) return;
  const list = readPendingGroupMembers(accountId, groupId).filter(
    (item) => item.accountId !== member,
  );
  const next = { ...own };
  if (list.length > 0) next[groupId] = list;
  else delete next[groupId];
  all[accountId] = next;
  writeAll(all);
}

export const PENDING_INVITE_STATUS = "Invited — joins when they next open Gram";
