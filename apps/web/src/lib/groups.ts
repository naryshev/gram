import { MAX_GROUP_ACCOUNTS, type AccountId } from "@gram/protocol";
import { parseAccountId } from "./account.js";

export const GROUP_CAP_MESSAGE = `Groups hold up to ${MAX_GROUP_ACCOUNTS} accounts.`;

export interface GroupRecord {
  id: string;
  name: string;
  topicId: string;
  owner: AccountId;
  members: AccountId[];
  kind: "group" | "channel";
  serverId?: string;
  channelId?: string;
  /** True when this conversation is a community Announcements channel (admin-only posting). */
  isAnnouncement?: boolean;
  /** Name last observed in GET /v1/conversations. */
  lastServerName?: string | null;
  /** Caller's role in this conversation from GET /v1/conversations. */
  role?: "owner" | "admin" | "member";
  /** Rename made on this device that the server list has not reflected yet. */
  pendingName?: string;
  /** Avatar data URL last observed in GET /v1/conversations. */
  lastServerAvatar?: string | null;
  /** Avatar change made on this device that the server list has not reflected yet. */
  pendingAvatar?: string | null;
  /**
   * Accounts this device knows were removed from the group, mapped to the invitedAt
   * timestamps of pending invites that predate the removal. Automatic retries ignore
   * those invites. A later, newly created invite has a different timestamp.
   */
  removedMembers?: Record<string, string[]>;
}

export function parseMemberAccounts(
  raw: string[],
  ownAccount: AccountId,
): { ok: true; members: AccountId[] } | { ok: false; message: string } {
  const members: AccountId[] = [];
  const seen = new Set<string>([ownAccount]);
  for (const value of raw) {
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    const parsed = parseAccountId(trimmed);
    if (!parsed.ok) return { ok: false, message: parsed.message };
    if (seen.has(parsed.accountId)) continue;
    seen.add(parsed.accountId);
    members.push(parsed.accountId);
  }
  if (members.length + 1 > MAX_GROUP_ACCOUNTS) {
    return { ok: false, message: GROUP_CAP_MESSAGE };
  }
  return { ok: true, members };
}

export function canAddMembers(currentCount: number, adding: number): boolean {
  return currentCount + adding <= MAX_GROUP_ACCOUNTS;
}

export function isPlaceholderGroupName(
  name: string | null | undefined,
  topicId?: string,
): boolean {
  const trimmed = name?.trim() ?? "";
  if (!trimmed) return true;
  if (trimmed === "Untitled group") return true;
  if (topicId && trimmed === `Group ${topicId}`) return true;
  if (/^Group 0\.0\.\d+$/.test(trimmed)) return true;
  return false;
}

export function fallbackGroupName(members: readonly string[], selfId?: string): string {
  const others = selfId ? members.filter((member) => member !== selfId) : [...members];
  if (others.length === 0) return "Untitled group";
  if (others.length <= 3) return `Group with ${others.join(", ")}`;
  return `Group with ${others.slice(0, 3).join(", ")} +${others.length - 3}`;
}

export function newConversationId(): string {
  return crypto.randomUUID();
}

/**
 * Legacy phantom self-group: an unnamed standalone group whose only member is the
 * caller. Older self-chat (Saved Notes) flows created these as kind "group" topics.
 * They are hidden from chat lists on the client; nothing is deleted on the server.
 * Named solo groups and community groups (serverId) are not phantoms.
 */
export function isPhantomSelfGroup(
  group: Pick<GroupRecord, "kind" | "name" | "topicId" | "members" | "serverId">,
  selfId: string | null | undefined,
): boolean {
  if (!selfId) return false;
  if (group.kind !== "group") return false;
  if (group.serverId) return false;
  if (group.members.length !== 1 || group.members[0] !== selfId) return false;
  return isPlaceholderGroupName(group.name, group.topicId);
}
