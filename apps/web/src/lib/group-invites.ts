import { encodeBase64Url, type AccountId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import {
  inviteUrl,
  listInvites,
  lookupInvite,
  parseInviteCode,
  saveInvites,
  type InviteRecord,
} from "./servers.js";

export const GROUP_INVITE_TTL_MS = 72 * 60 * 60 * 1000;
export const GROUP_INVITE_EXPIRED_COPY = "This invite link has expired";
export const GROUP_INVITE_EXPIRY_COPY = "Expires in 3 days";

export function isInviteExpired(expiresAt: string, now = Date.now()): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isNaN(expires) || expires <= now;
}

export function formatInviteExpiryLocal(expiresAt: string): string {
  const expires = new Date(expiresAt);
  if (Number.isNaN(expires.getTime())) return "";
  return expires.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export function inviteExpiryCopy(expiresAt: string): string {
  const local = formatInviteExpiryLocal(expiresAt);
  return local ? `${GROUP_INVITE_EXPIRY_COPY} · ${local}` : GROUP_INVITE_EXPIRY_COPY;
}

export function createGroupInviteRecord(
  conversationId: string,
  createdBy: AccountId,
  options: { now?: number; code?: string; expiresAt?: string } = {},
): InviteRecord {
  const parsed = parseAccountId(createdBy);
  if (!parsed.ok) throw new Error(parsed.message);
  const now = options.now ?? Date.now();
  const invite: InviteRecord = {
    code: options.code ?? encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    serverId: "",
    conversationId,
    createdBy: parsed.accountId,
    createdAt: new Date(now).toISOString(),
    expiresAt: options.expiresAt ?? new Date(now + GROUP_INVITE_TTL_MS).toISOString(),
  };
  saveInvites([...listInvites().filter((item) => item.code !== invite.code), invite]);
  return invite;
}

export function redeemGroupInviteRecord(
  code: string,
  account: AccountId,
): {
  status: "pending" | "member" | "unknown" | "expired" | "invalid";
  invite: InviteRecord | null;
} {
  const parsedAccount = parseAccountId(account);
  if (!parsedAccount.ok) return { status: "invalid", invite: null };
  const parsedCode = parseInviteCode(code);
  if (!parsedCode) return { status: "invalid", invite: null };
  const invite = lookupInvite(parsedCode);
  if (!invite?.conversationId) return { status: "unknown", invite: null };
  if (isInviteExpired(invite.expiresAt)) return { status: "expired", invite };
  return { status: "pending", invite };
}

export function groupInviteUrl(code: string): string {
  return inviteUrl(code);
}
