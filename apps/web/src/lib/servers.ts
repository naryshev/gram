import { encodeBase64Url, type AccountId } from "@gram/protocol";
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
  owner: AccountId;
  admins: AccountId[];
  members: AccountId[];
  pending: AccountId[];
  channels: ChannelRecord[];
}

export interface InviteRecord {
  code: string;
  serverId: string;
  createdBy: AccountId;
  createdAt: string;
  expiresAt: string;
}

const SERVER_KEY = "gram-servers";
const INVITE_KEY = "gram-invites";
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INVITE_CODE = /^[A-Za-z0-9_-]{8,64}$/;

let storagePrefix = "";

export function setServerStoragePrefix(prefix: string): void {
  storagePrefix = prefix;
}

function serverKey(): string {
  return `${storagePrefix}${SERVER_KEY}`;
}

function inviteKey(): string {
  return `${storagePrefix}${INVITE_KEY}`;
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

export function listServers(): ServerRecord[] {
  return readJson<ServerRecord[]>(serverKey(), []);
}

export function saveServers(servers: ServerRecord[]): void {
  writeJson(serverKey(), servers);
}

export function getServer(serverId: string): ServerRecord | null {
  return listServers().find((server) => server.id === serverId) ?? null;
}

export function upsertServer(server: ServerRecord): ServerRecord {
  const servers = listServers().filter((item) => item.id !== server.id);
  servers.push(server);
  saveServers(servers);
  return server;
}

export function createServerRecord(name: string, owner: AccountId): ServerRecord {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new Error("Enter a server name.");
  const parsed = parseAccountId(owner);
  if (!parsed.ok) throw new Error(parsed.message);
  const channelId = newConversationId();
  const server: ServerRecord = {
    id: newConversationId(),
    name: trimmed,
    owner: parsed.accountId,
    admins: [parsed.accountId],
    members: [parsed.accountId],
    pending: [],
    channels: [{ id: channelId, name: "general", groupId: newConversationId() }],
  };
  return upsertServer(server);
}

export function addChannelRecord(serverId: string, name: string, actor: AccountId): ServerRecord {
  const server = getServer(serverId);
  if (!server) throw new Error("That server was not found on this device.");
  if (!server.admins.includes(actor) && server.owner !== actor) {
    throw new Error("Only a server admin can create a channel.");
  }
  const trimmed = name.trim().replace(/^#/, "");
  if (trimmed.length === 0) throw new Error("Enter a channel name.");
  server.channels.push({ id: newConversationId(), name: trimmed, groupId: newConversationId() });
  return upsertServer(server);
}

export function listInvites(): InviteRecord[] {
  return readJson<InviteRecord[]>(inviteKey(), []);
}

export function saveInvites(invites: InviteRecord[]): void {
  writeJson(inviteKey(), invites);
}

export function createInviteRecord(serverId: string, createdBy: AccountId): InviteRecord {
  const server = getServer(serverId);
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
  const invites = listInvites().filter((item) => item.code !== invite.code);
  invites.push(invite);
  saveInvites(invites);
  return invite;
}

export function lookupInvite(code: string): InviteRecord | null {
  const parsed = parseInviteCode(code);
  if (!parsed) return null;
  return listInvites().find((invite) => invite.code === parsed) ?? null;
}

export function redeemInviteRecord(
  code: string,
  account: AccountId,
): { status: "pending" | "member" | "unknown" | "expired" | "invalid"; server: ServerRecord | null } {
  const parsedAccount = parseAccountId(account);
  if (!parsedAccount.ok) {
    return { status: "invalid", server: null };
  }
  const parsedCode = parseInviteCode(code);
  if (!parsedCode) return { status: "invalid", server: null };
  const invite = lookupInvite(parsedCode);
  if (!invite) return { status: "unknown", server: null };
  if (Date.parse(invite.expiresAt) <= Date.now()) {
    return { status: "expired", server: getServer(invite.serverId) };
  }
  const server = getServer(invite.serverId);
  if (!server) return { status: "unknown", server: null };
  if (server.members.includes(parsedAccount.accountId)) {
    return { status: "member", server };
  }
  if (!server.pending.includes(parsedAccount.accountId)) {
    server.pending.push(parsedAccount.accountId);
    upsertServer(server);
  }
  return { status: "pending", server };
}

export function approvePendingMember(serverId: string, account: AccountId, actor: AccountId): ServerRecord {
  const parsed = parseAccountId(account);
  if (!parsed.ok) throw new Error(parsed.message);
  const server = getServer(serverId);
  if (!server) throw new Error("That server was not found on this device.");
  if (!server.admins.includes(actor) && server.owner !== actor) {
    throw new Error("Only a server admin can approve a pending member.");
  }
  server.pending = server.pending.filter((item) => item !== parsed.accountId);
  if (!server.members.includes(parsed.accountId)) server.members.push(parsed.accountId);
  return upsertServer(server);
}

export function isServerAdmin(server: ServerRecord, account: AccountId): boolean {
  return server.owner === account || server.admins.includes(account);
}
