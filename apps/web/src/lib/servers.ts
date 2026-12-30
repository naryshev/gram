import { encodeBase64Url, type AccountId } from "@gram/protocol";
import type { ServerGroupSummary } from "@gram/api-client";
import { parseAccountId } from "./account.js";
import { APP_ORIGIN } from "./config.js";
import { newConversationId } from "./groups.js";

export const INVITE_PENDING_COPY = "waiting for an admin to let you in";

export interface ChannelRecord {
  id: string;
  name: string;
  groupId: string;
}

export interface ServerRecord {
  id: string;
  name: string;
  description?: string;
  icon?: string | null;
  avatarHash?: string | null;
  avatarDataUrl?: string | null;
  owner: AccountId;
  role?: "owner" | "admin" | "member" | null;
  memberCount?: number;
  announcementsConversationId?: string | null;
  generalConversationId?: string | null;
  createdAt?: string;
  groups?: ServerGroupSummary[];
  admins: AccountId[];
  members: AccountId[];
  pending: AccountId[];
  channels: ChannelRecord[];
}

export interface InviteRecord {
  code: string;
  serverId: string;
  conversationId?: string;
  createdBy: AccountId;
  createdAt: string;
  expiresAt: string;
}

const SERVER_KEY = "gram-servers";
const INVITE_KEY = "gram-invites";
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_CODE = /^[A-Za-z0-9_-]{8,64}$/;

let activeServerAccount: string | null = null;

export function setActiveServerAccount(accountId: string | null): void {
  activeServerAccount = accountId;
}

function resolveAccount(accountId?: string | null): string | null {
  return accountId ?? activeServerAccount;
}

export function serversStorageKey(accountId?: string | null): string {
  const acct = resolveAccount(accountId);
  return acct ? `${SERVER_KEY}:${acct}` : SERVER_KEY;
}

export function invitesStorageKey(accountId?: string | null): string {
  const acct = resolveAccount(accountId);
  return acct ? `${INVITE_KEY}:${acct}` : INVITE_KEY;
}

export function migrateLegacyServersForAccount(accountId: string): void {
  const namespacedServers = serversStorageKey(accountId);
  const rawLegacyServers = localStorage.getItem(SERVER_KEY);
  let migratedServerIds = new Set<string>();
  if (rawLegacyServers !== null) {
    if (localStorage.getItem(namespacedServers) === null) {
      const legacy = readJson<ServerRecord[]>(SERVER_KEY, []);
      if (Array.isArray(legacy)) {
        const mine = legacy.filter(
          (server) =>
            server &&
            (server.owner === accountId ||
              (Array.isArray(server.members) && server.members.includes(accountId)) ||
              (Array.isArray(server.admins) && server.admins.includes(accountId))),
        );
        migratedServerIds = new Set(mine.map((server) => server.id));
        if (mine.length > 0) writeJson(namespacedServers, mine);
      }
    }
    try {
      localStorage.removeItem(SERVER_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  const namespacedInvites = invitesStorageKey(accountId);
  const rawLegacyInvites = localStorage.getItem(INVITE_KEY);
  if (rawLegacyInvites !== null) {
    if (localStorage.getItem(namespacedInvites) === null) {
      const legacy = readJson<InviteRecord[]>(INVITE_KEY, []);
      if (Array.isArray(legacy)) {
        const mine = legacy.filter(
          (invite) =>
            invite &&
            (invite.createdBy === accountId || migratedServerIds.has(invite.serverId)),
        );
        if (mine.length > 0) writeJson(namespacedInvites, mine);
      }
    }
    try {
      localStorage.removeItem(INVITE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
}

export function purgeLegacyServerKeys(): void {
  for (const key of [SERVER_KEY, INVITE_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors.
    }
  }
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

export function inviteUrl(code: string): string {
  return `${APP_ORIGIN}/i/${code}`;
}

export function parseInviteCode(raw: string): string | null {
  const value = raw.trim();
  if (!INVITE_CODE.test(value)) return null;
  if (/^0x/i.test(value)) return null;
  return value;
}

export function listServers(accountId?: string): ServerRecord[] {
  return readJson<ServerRecord[]>(serversStorageKey(accountId), []);
}

export function saveServers(servers: ServerRecord[], accountId?: string): void {
  writeJson(serversStorageKey(accountId), servers);
}

export function getServer(serverId: string, accountId?: string): ServerRecord | null {
  return listServers(accountId).find((server) => server.id === serverId) ?? null;
}

export function upsertServer(server: ServerRecord, accountId?: string): ServerRecord {
  const servers = listServers(accountId).filter((item) => item.id !== server.id);
  servers.push(server);
  saveServers(servers, accountId);
  return server;
}

export function createServerRecord(name: string, owner: AccountId, id?: string): ServerRecord {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new Error("Enter a server name.");
  const parsed = parseAccountId(owner);
  if (!parsed.ok) throw new Error(parsed.message);
  const channelId = newConversationId();
  const server: ServerRecord = {
    id: id && id.trim().length > 0 ? id.trim() : newConversationId(),
    name: trimmed,
    owner: parsed.accountId,
    admins: [parsed.accountId],
    members: [parsed.accountId],
    pending: [],
    channels: [{ id: channelId, name: "general", groupId: newConversationId() }],
  };
  const scope = activeServerAccount ? parsed.accountId : undefined;
  return upsertServer(server, scope);
}

export function addChannelRecord(serverId: string, name: string, actor: AccountId): ServerRecord {
  const scope = activeServerAccount ? actor : undefined;
  const server = getServer(serverId, scope);
  if (!server) throw new Error("That server was not found on this device.");
  if (!server.admins.includes(actor) && server.owner !== actor) {
    throw new Error("Only a server admin can create a channel.");
  }
  const trimmed = name.trim().replace(/^#/, "");
  if (trimmed.length === 0) throw new Error("Enter a channel name.");
  server.channels.push({ id: newConversationId(), name: trimmed, groupId: newConversationId() });
  return upsertServer(server, scope);
}

export function listInvites(accountId?: string): InviteRecord[] {
  return readJson<InviteRecord[]>(invitesStorageKey(accountId), []);
}

export function saveInvites(invites: InviteRecord[], accountId?: string): void {
  writeJson(invitesStorageKey(accountId), invites);
}

export function createInviteRecord(serverId: string, createdBy: AccountId): InviteRecord {
  const scope = activeServerAccount ? createdBy : undefined;
  const server = getServer(serverId, scope);
  if (!server) throw new Error("That server was not found on this device.");
  if (!server.admins.includes(createdBy) && server.owner !== createdBy) {
    throw new Error("Only a server admin can create an invite.");
  }
  const invite: InviteRecord = {
    code: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    serverId,
    createdBy,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + INVITE_TTL_MS).toISOString(),
  };
  const invites = listInvites(scope).filter((item) => item.code !== invite.code);
  invites.push(invite);
  saveInvites(invites, scope);
  return invite;
}

export function lookupInvite(code: string, accountId?: string): InviteRecord | null {
  const parsed = parseInviteCode(code);
  if (!parsed) return null;
  return listInvites(accountId).find((invite) => invite.code === parsed) ?? null;
}

export function redeemInviteRecord(
  code: string,
  account: AccountId,
): {
  status: "pending" | "member" | "unknown" | "expired" | "invalid";
  server: ServerRecord | null;
} {
  const parsedAccount = parseAccountId(account);
  if (!parsedAccount.ok) {
    return { status: "invalid", server: null };
  }
  const parsedCode = parseInviteCode(code);
  if (!parsedCode) return { status: "invalid", server: null };
  // Only the current account's invite namespace (or the legacy un-namespaced key when
  // no account is active). Never scan other accounts' gram-invites:<account> keys.
  const invite = lookupInvite(parsedCode);
  const ownerScope: string | undefined = activeServerAccount ?? undefined;
  if (!invite) return { status: "unknown", server: null };
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    return { status: "expired", server: getServer(invite.serverId, ownerScope) };
  }
  const server = getServer(invite.serverId, ownerScope);
  if (!server) return { status: "unknown", server: null };
  if (server.members.includes(parsedAccount.accountId)) {
    return { status: "member", server };
  }
  if (!server.pending.includes(parsedAccount.accountId)) {
    server.pending.push(parsedAccount.accountId);
    upsertServer(server, ownerScope);
  }
  return { status: "pending", server };
}

export function approvePendingMember(
  serverId: string,
  account: AccountId,
  actor: AccountId,
): ServerRecord {
  const parsed = parseAccountId(account);
  if (!parsed.ok) throw new Error(parsed.message);
  const scope = activeServerAccount ? actor : undefined;
  const server = getServer(serverId, scope);
  if (!server) throw new Error("That server was not found on this device.");
  if (!server.admins.includes(actor) && server.owner !== actor) {
    throw new Error("Only a server admin can approve a pending member.");
  }
  server.pending = server.pending.filter((item) => item !== parsed.accountId);
  if (!server.members.includes(parsed.accountId)) server.members.push(parsed.accountId);
  return upsertServer(server, scope);
}

export function isServerAdmin(server: ServerRecord, account: AccountId): boolean {
  return server.owner === account || server.admins.includes(account);
}

export function deleteServerRecord(serverId: string, accountId?: string | null): void {
  const existing = listServers(accountId ?? undefined);
  const next = existing.filter((item) => item.id !== serverId);
  writeJson(serversStorageKey(accountId), next);
}

export function replaceServers(next: ServerRecord[], accountId?: string | null): ServerRecord[] {
  writeJson(serversStorageKey(accountId), next);
  return next;
}
