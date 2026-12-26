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

export function newConversationId(): string {
  return crypto.randomUUID();
}
