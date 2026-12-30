import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  COMMUNITY_DESCRIPTION_MAX,
  COMMUNITY_ICON_MAX,
  ErrorCode,
  INVITE_DEFAULT_TTL_SECONDS,
  INVITE_MAX_TTL_SECONDS,
  isAccountId,
  type Server,
  type ServerAvatarResponse,
  type ServerGroupSummary,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import {
  acl,
  channels,
  conversationPendingMembers,
  conversations,
  inviteRedemptions,
  invites,
  serverMembers,
  servers,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";
import type { ApiRuntime } from "../runtime.js";
import { sanitizeConversationName } from "../relay/service.js";
import {
  conversationAvatarHash,
  validateConversationAvatar,
} from "../conversations/avatar.js";

const DEFAULT_TTL_MS = INVITE_DEFAULT_TTL_SECONDS * 1000;
const MAX_TTL_MS = INVITE_MAX_TTL_SECONDS * 1000;
const MAX_PENDING_PER_CONVERSATION = 50;
const ACCESS_DENIED_MESSAGE = "access denied to community";

function sanitizeCommunityDescription(raw: string | undefined): string {
  if (raw === undefined) return "";
  let cleaned = "";
  for (const ch of raw) {
    if (ch === "\r") continue;
    if (ch === "\n") {
      cleaned += "\n";
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) {
      cleaned += " ";
      continue;
    }
    if (/\p{Cf}/u.test(ch)) {
      continue;
    }
    cleaned += ch;
  }
  const normalized = cleaned
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length > COMMUNITY_DESCRIPTION_MAX) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      `community description exceeds ${COMMUNITY_DESCRIPTION_MAX} characters`,
    );
  }
  return normalized;
}

function sanitizeCommunityIcon(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) continue;
    // Allow ZWJ (U+200D) and variation selector-16 (U+FE0F) for compound emoji,
    // while stripping bidi/other format chars.
    if (code !== 0x200d && code !== 0xfe0f && /\p{Cf}/u.test(ch)) continue;
    cleaned += ch;
  }
  const normalized = cleaned.trim();
  if (normalized.length === 0) return null;
  if (normalized.length > COMMUNITY_ICON_MAX) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      `community icon exceeds ${COMMUNITY_ICON_MAX} characters`,
    );
  }
  return normalized;
}

function normalizeServerRole(role: string): "owner" | "admin" | "member" {
  if (role === "owner" || role === "admin") return role;
  return "member";
}

export function resolveInviteExpiry(
  input: { expiresAt?: string; ttlSeconds?: number },
  now = Date.now(),
): Date {
  let expiresAt: Date;
  if (input.expiresAt) {
    expiresAt = new Date(input.expiresAt);
  } else if (input.ttlSeconds !== undefined) {
    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds <= 0) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        "invite TTL must be a positive number of seconds",
      );
    }
    expiresAt = new Date(now + input.ttlSeconds * 1000);
  } else {
    expiresAt = new Date(now + DEFAULT_TTL_MS);
  }
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invite expiry must be in the future");
  }
  if (expiresAt.getTime() - now > MAX_TTL_MS) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invite expiry cannot exceed 30 days");
  }
  return expiresAt;
}

function inviteCode(): string {
  return randomNonce().replace(/[^A-Za-z0-9_-]/g, "A").slice(0, 22);
}

async function hydrateServersForMember(
  db: Database,
  serverRows: Array<typeof servers.$inferSelect>,
  callerAccount: string,
  roleByServer: Map<string, "owner" | "admin" | "member">,
): Promise<Server[]> {
  if (serverRows.length === 0) return [];
  const serverIds = serverRows.map((row) => row.id);

  const [memberRows, convRows] = await Promise.all([
    db
      .select({ serverId: serverMembers.serverId, account: serverMembers.account })
      .from(serverMembers)
      .where(and(inArray(serverMembers.serverId, serverIds), eq(serverMembers.status, "member"))),
    db
      .select({
        id: conversations.id,
        serverId: conversations.serverId,
        topicId: conversations.topicId,
        kind: conversations.kind,
        name: conversations.name,
        avatar: conversations.avatar,
        isAnnouncement: conversations.isAnnouncement,
        createdAt: conversations.createdAt,
      })
      .from(conversations)
      .where(and(inArray(conversations.serverId, serverIds), isNull(conversations.hiddenAt))),
  ]);

  const memberCountByServer = new Map<string, number>();
  for (const row of memberRows) {
    memberCountByServer.set(row.serverId, (memberCountByServer.get(row.serverId) ?? 0) + 1);
  }

  const convIds = convRows.map((row) => row.id);
  const [aclRows, pendingRows] =
    convIds.length > 0
      ? await Promise.all([
          db
            .select({
              conversationId: acl.conversationId,
              account: acl.account,
              role: acl.role,
            })
            .from(acl)
            .where(inArray(acl.conversationId, convIds)),
          db
            .select({
              conversationId: conversationPendingMembers.conversationId,
            })
            .from(conversationPendingMembers)
            .where(
              and(
                inArray(conversationPendingMembers.conversationId, convIds),
                eq(conversationPendingMembers.account, callerAccount),
              ),
            ),
        ])
      : [[], []];

  const convMemberCount = new Map<string, number>();
  const callerConvRole = new Map<string, "owner" | "admin" | "member">();
  for (const row of aclRows) {
    convMemberCount.set(row.conversationId, (convMemberCount.get(row.conversationId) ?? 0) + 1);
    if (row.account === callerAccount) {
      callerConvRole.set(row.conversationId, normalizeServerRole(row.role));
    }
  }
  const callerPending = new Set(pendingRows.map((row) => row.conversationId));

  const groupsByServer = new Map<string, ServerGroupSummary[]>();
  for (const conv of convRows) {
    if (!conv.serverId) continue;
    const myRole = callerConvRole.get(conv.id) ?? null;
    const isMember = myRole !== null;
    const summary: ServerGroupSummary = {
      id: conv.id,
      // Never leak topicId to community members who are not on the group's ACL.
      topicId: isMember ? conv.topicId : null,
      name: conv.name ?? (conv.isAnnouncement ? "Announcements" : null),
      avatarHash: conversationAvatarHash(conv.avatar ?? null),
      isAnnouncement: conv.isAnnouncement,
      memberCount: convMemberCount.get(conv.id) ?? 0,
      isMember,
      isPending: !isMember && callerPending.has(conv.id),
      role: myRole,
    };
    const list = groupsByServer.get(conv.serverId) ?? [];
    list.push(summary);
    groupsByServer.set(conv.serverId, list);
  }

  // Sort groups inside each community: Announcements first, then member groups, then other groups.
  for (const list of groupsByServer.values()) {
    list.sort((a, b) => {
      if (a.isAnnouncement !== b.isAnnouncement) return a.isAnnouncement ? -1 : 1;
      if (a.isMember !== b.isMember) return a.isMember ? -1 : 1;
      return (a.name ?? a.id).localeCompare(b.name ?? b.id);
    });
  }

  return serverRows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    ...(row.icon ? { icon: row.icon } : {}),
    avatarHash: conversationAvatarHash(row.avatar ?? null),
    owner: row.owner,
    role: roleByServer.get(row.id) ?? null,
    memberCount: memberCountByServer.get(row.id) ?? 0,
    announcementsConversationId: row.announcementsConversationId ?? null,
    generalConversationId: row.generalConversationId ?? null,
    createdAt: row.createdAt.toISOString(),
    groups: groupsByServer.get(row.id) ?? [],
  }));
}

export async function createServer(
  db: Database,
  runtime: ApiRuntime,
  owner: string,
  input: { name: string; description?: string; icon?: string | null; avatar?: string | null },
): Promise<Server> {
  const name = sanitizeConversationName(input.name);
  if (!name) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "community name cannot be empty");
  }
  const description = sanitizeCommunityDescription(input.description);
  const icon = sanitizeCommunityIcon(input.icon);
  const avatar =
    input.avatar !== undefined ? validateConversationAvatar(input.avatar) : null;

  // Allocate topics for Announcements and General before opening the DB transaction.
  const [announcementsTopic, generalTopic] = await Promise.all([
    runtime.relay.createTopic({ memo: "gram-community-announcements", submitKey: true }),
    runtime.relay.createTopic({ memo: "gram-community-general", submitKey: true }),
  ]);

  const id = randomNonce();
  const announcementsConvId = randomNonce();
  const announcementsChanId = randomNonce();
  const generalConvId = randomNonce();

  await db.transaction(async (tx) => {
    await tx.insert(servers).values({
      id,
      name,
      description,
      icon,
      avatar,
      owner,
      isPublic: false,
    });
    await tx.insert(serverMembers).values({
      serverId: id,
      account: owner,
      role: "owner",
      status: "member",
    });

    // Announcements channel (admin-only posting enforced on server + UI).
    await tx.insert(conversations).values({
      id: announcementsConvId,
      topicId: announcementsTopic,
      kind: "channel",
      serverId: id,
      channelId: announcementsChanId,
      createdBy: owner,
      name: "Announcements",
      isAnnouncement: true,
    });
    await tx.insert(acl).values({
      conversationId: announcementsConvId,
      account: owner,
      role: "owner",
    });
    await tx.insert(channels).values({
      id: announcementsChanId,
      serverId: id,
      name: "Announcements",
      conversationId: announcementsConvId,
      isPrivate: false,
    });

    // General group.
    await tx.insert(conversations).values({
      id: generalConvId,
      topicId: generalTopic,
      kind: "group",
      serverId: id,
      createdBy: owner,
      name: "General",
      isAnnouncement: false,
    });
    await tx.insert(acl).values({
      conversationId: generalConvId,
      account: owner,
      role: "owner",
    });

    await tx
      .update(servers)
      .set({
        announcementsConversationId: announcementsConvId,
        generalConversationId: generalConvId,
      })
      .where(eq(servers.id, id));
  });

  return getServer(db, id, owner);
}

export async function listServers(db: Database, callerAccount: string): Promise<{ servers: Server[] }> {
  const memberships = await db
    .select({ serverId: serverMembers.serverId, role: serverMembers.role })
    .from(serverMembers)
    .where(and(eq(serverMembers.account, callerAccount), eq(serverMembers.status, "member")));
  if (memberships.length === 0) return { servers: [] };

  const roleByServer = new Map<string, "owner" | "admin" | "member">(
    memberships.map((m) => [m.serverId, normalizeServerRole(m.role)]),
  );
  const serverIds = memberships.map((m) => m.serverId);
  const rows = await db
    .select()
    .from(servers)
    .where(inArray(servers.id, serverIds))
    .orderBy(desc(servers.createdAt));

  const hydrated = await hydrateServersForMember(db, rows, callerAccount, roleByServer);
  return { servers: hydrated };
}

export async function getServer(db: Database, id: string, callerAccount?: string): Promise<Server> {
  const rows = await db.select().from(servers).where(eq(servers.id, id)).limit(1);
  const row = rows[0];
  if (!row) {
    // Identical 403 body for unknown and foreign communities.
    throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
  }

  let activeRole: "owner" | "admin" | "member" | null = null;
  if (callerAccount) {
    const member = await db
      .select({ role: serverMembers.role, status: serverMembers.status })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, id), eq(serverMembers.account, callerAccount)))
      .limit(1);
    if (member[0]?.status === "member") {
      activeRole = normalizeServerRole(member[0].role);
    } else if (row.owner === callerAccount) {
      activeRole = "owner";
    }
  }

  if (!activeRole) {
    if (!row.isPublic) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const memberRows = await db
      .select({ account: serverMembers.account })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, id), eq(serverMembers.status, "member")));
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      ...(row.icon ? { icon: row.icon } : {}),
      avatarHash: conversationAvatarHash(row.avatar ?? null),
      owner: row.owner,
      role: null,
      memberCount: memberRows.length,
      createdAt: row.createdAt.toISOString(),
      groups: [],
    };
  }

  const hydrated = await hydrateServersForMember(
    db,
    [row],
    callerAccount!,
    new Map([[row.id, activeRole]]),
  );
  return hydrated[0]!;
}

export async function getServerAvatar(
  db: Database,
  serverId: string,
  callerAccount: string,
): Promise<ServerAvatarResponse> {
  const rows = await db
    .select({ id: servers.id, avatar: servers.avatar })
    .from(serverMembers)
    .innerJoin(servers, eq(servers.id, serverMembers.serverId))
    .where(
      and(
        eq(serverMembers.serverId, serverId),
        eq(serverMembers.account, callerAccount),
        eq(serverMembers.status, "member"),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
  }
  const avatar = row.avatar ?? null;
  return { serverId: row.id, avatar, avatarHash: conversationAvatarHash(avatar) };
}

export async function requireServerMember(db: Database, serverId: string, account: string) {
  const rows = await db
    .select()
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
    .limit(1);
  const member = rows[0];
  if (!member || member.status !== "member") {
    throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
  }
  return member;
}

export async function requireServerAdmin(db: Database, serverId: string, account: string) {
  const rows = await db
    .select()
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
    .limit(1);
  const member = rows[0];
  if (!member || member.status !== "member" || (member.role !== "owner" && member.role !== "admin")) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
  }
  return member;
}

export async function updateServer(
  db: Database,
  serverId: string,
  callerAccount: string,
  input: {
    name?: string;
    description?: string;
    icon?: string | null;
    avatar?: string | null;
  },
): Promise<Server> {
  await requireServerAdmin(db, serverId, callerAccount);
  const patch: Partial<typeof servers.$inferInsert> = {};
  if (input.name !== undefined) {
    const name = sanitizeConversationName(input.name);
    if (!name) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "community name cannot be empty");
    }
    patch.name = name;
  }
  if (input.description !== undefined) {
    patch.description = sanitizeCommunityDescription(input.description);
  }
  if (input.icon !== undefined) {
    patch.icon = sanitizeCommunityIcon(input.icon);
  }
  if (input.avatar !== undefined) {
    patch.avatar = validateConversationAvatar(input.avatar);
  }
  await db.update(servers).set(patch).where(eq(servers.id, serverId));
  return getServer(db, serverId, callerAccount);
}

export async function deleteServer(
  db: Database,
  serverId: string,
  callerAccount: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`SELECT id, owner FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    const serverRow = (locked as unknown as Array<{ id: string; owner: string }>)[0];
    if (!serverRow) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const member = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, callerAccount)))
      .limit(1);
    if (!member[0] || member[0].status !== "member" || member[0].role !== "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }

    // Clear invites & redemptions for this community.
    const serverInvites = await tx
      .select({ code: invites.code })
      .from(invites)
      .where(eq(invites.serverId, serverId));
    const codes = serverInvites.map((i) => i.code);
    if (codes.length > 0) {
      await tx.delete(inviteRedemptions).where(inArray(inviteRedemptions.code, codes));
      await tx.delete(invites).where(inArray(invites.code, codes));
    }

    // Clear channels.
    await tx.delete(channels).where(eq(channels.serverId, serverId));

    // Clear pointers on server row before hiding announcements.
    await tx
      .update(servers)
      .set({ announcementsConversationId: null, generalConversationId: null })
      .where(eq(servers.id, serverId));

    // Hide Announcements conversations and revoke all ACLs so nobody can read/post.
    const announcementConvs = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.serverId, serverId), eq(conversations.isAnnouncement, true)));
    const annIds = announcementConvs.map((c) => c.id);
    if (annIds.length > 0) {
      await tx.delete(conversationPendingMembers).where(inArray(conversationPendingMembers.conversationId, annIds));
      await tx.delete(acl).where(inArray(acl.conversationId, annIds));
      await tx
        .update(conversations)
        .set({ hiddenAt: new Date(), serverId: null, channelId: null })
        .where(inArray(conversations.id, annIds));
    }

    // Detach remaining groups back to standalone so members do not lose their E2EE history.
    await tx
      .update(conversations)
      .set({ serverId: null, channelId: null })
      .where(eq(conversations.serverId, serverId));

    await tx.delete(serverMembers).where(eq(serverMembers.serverId, serverId));
    await tx.delete(servers).where(eq(servers.id, serverId));
  });
}

async function revokeCommunityAccessInTx(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  serverId: string,
  account: string,
): Promise<void> {
  await tx
    .delete(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));

  // Revoke Announcements ACL access immediately.
  const annConvs = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.serverId, serverId), eq(conversations.isAnnouncement, true)));
  if (annConvs.length > 0) {
    await tx
      .delete(acl)
      .where(
        and(
          inArray(
            acl.conversationId,
            annConvs.map((c) => c.id),
          ),
          eq(acl.account, account),
        ),
      );
  }

  // Clear pending group join requests in this community.
  const serverConvs = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.serverId, serverId));
  if (serverConvs.length > 0) {
    await tx
      .delete(conversationPendingMembers)
      .where(
        and(
          inArray(
            conversationPendingMembers.conversationId,
            serverConvs.map((c) => c.id),
          ),
          eq(conversationPendingMembers.account, account),
        ),
      );
  }
}

export async function leaveServer(
  db: Database,
  serverId: string,
  callerAccount: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    if ((locked as unknown as Array<{ id: string }>).length === 0) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const member = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, callerAccount)))
      .limit(1);
    if (!member[0] || member[0].status !== "member") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    if (member[0].role === "owner") {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        "community owner must delete the community before leaving",
      );
    }
    await revokeCommunityAccessInTx(tx, serverId, callerAccount);
  });
}

export async function removeServerMember(
  db: Database,
  serverId: string,
  callerAccount: string,
  targetAccount: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const locked = await tx.execute(
      sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    if ((locked as unknown as Array<{ id: string }>).length === 0) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const actorRows = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, callerAccount)))
      .limit(1);
    const actor = actorRows[0];
    if (!actor || actor.status !== "member" || (actor.role !== "owner" && actor.role !== "admin")) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const targetRows = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, targetAccount)))
      .limit(1);
    const target = targetRows[0];
    if (!target) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "member not found in community");
    }
    if (target.role === "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "cannot remove the community owner");
    }
    if (target.role === "admin" && actor.role !== "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner can remove an admin");
    }
    await revokeCommunityAccessInTx(tx, serverId, targetAccount);
  });
}

export async function createServerGroup(
  db: Database,
  runtime: ApiRuntime,
  serverId: string,
  callerAccount: string,
  input: { name: string; members?: string[]; avatar?: string | null },
) {
  await requireServerAdmin(db, serverId, callerAccount);
  const name = sanitizeConversationName(input.name);
  if (!name) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "group name cannot be empty");
  }
  const unique = [...new Set([callerAccount, ...(input.members ?? [])])];
  for (const acct of unique) {
    if (!isAccountId(acct)) {
      throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
    }
  }
  if (unique.length > 500) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "groups are limited to 500 accounts");
  }
  const avatar =
    input.avatar !== undefined ? validateConversationAvatar(input.avatar) : null;

  const topicId = await runtime.relay.createTopic({ memo: "gram-community-group", submitKey: true });
  const conversationId = randomNonce();

  await db.transaction(async (tx) => {
    await tx.insert(conversations).values({
      id: conversationId,
      topicId,
      kind: "group",
      serverId,
      createdBy: callerAccount,
      name,
      avatar,
      isAnnouncement: false,
    });
    for (const member of unique) {
      await tx.insert(acl).values({
        conversationId,
        account: member,
        role: member === callerAccount ? "owner" : "member",
      });
    }
  });

  return {
    conversationId,
    topicId,
    name,
    avatarHash: conversationAvatarHash(avatar),
  };
}

export async function attachGroupToServer(
  db: Database,
  serverId: string,
  conversationId: string,
  callerAccount: string,
): Promise<void> {
  await requireServerAdmin(db, serverId, callerAccount);
  await db.transaction(async (tx) => {
    const lockedServer = await tx.execute(
      sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    if ((lockedServer as unknown as Array<{ id: string }>).length === 0) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }

    const lockedConv = await tx.execute(
      sql`SELECT id, kind, server_id, is_announcement, hidden_at FROM conversations WHERE id = ${conversationId} FOR UPDATE`,
    );
    const conv = (
      lockedConv as unknown as Array<{
        id: string;
        kind: string;
        server_id: string | null;
        is_announcement: boolean;
        hidden_at: Date | null;
      }>
    )[0];

    const callerAcl = conv
      ? await tx
          .select({ role: acl.role })
          .from(acl)
          .where(and(eq(acl.conversationId, conversationId), eq(acl.account, callerAccount)))
          .limit(1)
      : [];
    const role = callerAcl[0]?.role;
    if (!conv || conv.hidden_at !== null || (role !== "owner" && role !== "admin")) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "only group owners or admins can add this group");
    }
    if (conv.kind !== "group" || conv.is_announcement) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "only groups can be added to a community");
    }
    if (conv.server_id !== null && conv.server_id !== serverId) {
      throw new HttpError(
        409,
        ErrorCode.CONFLICT,
        "group already belongs to another community",
      );
    }
    if (conv.server_id === serverId) return;

    await tx
      .update(conversations)
      .set({ serverId })
      .where(eq(conversations.id, conversationId));
  });
}

export async function detachGroupFromServer(
  db: Database,
  serverId: string,
  conversationId: string,
  callerAccount: string,
): Promise<void> {
  await requireServerAdmin(db, serverId, callerAccount);
  await db.transaction(async (tx) => {
    const lockedConv = await tx.execute(
      sql`SELECT id, server_id, is_announcement, hidden_at FROM conversations WHERE id = ${conversationId} FOR UPDATE`,
    );
    const conv = (
      lockedConv as unknown as Array<{
        id: string;
        server_id: string | null;
        is_announcement: boolean;
        hidden_at: Date | null;
      }>
    )[0];
    if (!conv || conv.hidden_at !== null || conv.server_id !== serverId) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    if (conv.is_announcement) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        "cannot remove the community Announcements channel",
      );
    }
    await tx
      .update(conversations)
      .set({ serverId: null, channelId: null })
      .where(eq(conversations.id, conversationId));
  });
}

export async function joinServerGroup(
  db: Database,
  serverId: string,
  conversationId: string,
  callerAccount: string,
): Promise<{ serverId: string; conversationId: string; status: "member" | "pending" }> {
  await requireServerMember(db, serverId, callerAccount);
  return db.transaction(async (tx) => {
    const lockedConv = await tx.execute(
      sql`SELECT id, kind, server_id, is_announcement, hidden_at FROM conversations WHERE id = ${conversationId} FOR UPDATE`,
    );
    const conv = (
      lockedConv as unknown as Array<{
        id: string;
        kind: string;
        server_id: string | null;
        is_announcement: boolean;
        hidden_at: Date | null;
      }>
    )[0];
    if (
      !conv ||
      conv.hidden_at !== null ||
      conv.server_id !== serverId ||
      conv.kind !== "group" ||
      conv.is_announcement
    ) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }

    const existingMember = await tx
      .select({ account: acl.account })
      .from(acl)
      .where(and(eq(acl.conversationId, conversationId), eq(acl.account, callerAccount)))
      .limit(1);
    if (existingMember[0]) {
      return { serverId, conversationId, status: "member" as const };
    }

    const existingPending = await tx
      .select({ account: conversationPendingMembers.account })
      .from(conversationPendingMembers)
      .where(
        and(
          eq(conversationPendingMembers.conversationId, conversationId),
          eq(conversationPendingMembers.account, callerAccount),
        ),
      )
      .limit(1);
    if (existingPending[0]) {
      return { serverId, conversationId, status: "pending" as const };
    }

    const countRows = await tx
      .select({ account: conversationPendingMembers.account })
      .from(conversationPendingMembers)
      .where(eq(conversationPendingMembers.conversationId, conversationId));
    if (countRows.length >= MAX_PENDING_PER_CONVERSATION) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        `group pending queue is full (max ${MAX_PENDING_PER_CONVERSATION})`,
      );
    }

    await tx
      .insert(conversationPendingMembers)
      .values({
        conversationId,
        account: callerAccount,
        invitedBy: callerAccount,
      })
      .onConflictDoNothing();

    return { serverId, conversationId, status: "pending" as const };
  });
}

async function requireConversationAdmin(db: Database, conversationId: string, account: string) {
  const rows = await db
    .select()
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)))
    .limit(1);
  const member = rows[0];
  if (!member || (member.role !== "owner" && member.role !== "admin")) {
    throw new HttpError(
      403,
      ErrorCode.FORBIDDEN,
      "only conversation owners or admins may create invites",
    );
  }
}

export async function createInvite(
  db: Database,
  account: string,
  input: {
    serverId?: string;
    conversationId?: string;
    expiresAt?: string;
    ttlSeconds?: number;
    maxUses?: number;
    autoApprove?: boolean;
  },
) {
  if (!input.serverId && !input.conversationId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "serverId or conversationId is required");
  }
  if (input.serverId) await requireServerAdmin(db, input.serverId, account);
  if (input.conversationId) await requireConversationAdmin(db, input.conversationId, account);
  const expiresAt = resolveInviteExpiry(input);
  const code = inviteCode();
  await db.insert(invites).values({
    code,
    serverId: input.serverId ?? null,
    conversationId: input.conversationId ?? null,
    expiresAt,
    createdBy: account,
    maxUses: input.maxUses ?? null,
    uses: 0,
    autoApprove: Boolean(input.autoApprove),
  });
  const expires = expiresAt.toISOString();
  return { code, expires, expiresAt: expires };
}

export async function listServerInvites(db: Database, serverId: string, account: string) {
  await requireServerAdmin(db, serverId, account);
  const rows = await db
    .select()
    .from(invites)
    .where(eq(invites.serverId, serverId))
    .orderBy(desc(invites.createdAt));
  const now = Date.now();
  return {
    invites: rows.map((invite) => {
      const expired =
        invite.expiresAt.getTime() <= now ||
        (invite.maxUses !== null && invite.uses >= invite.maxUses);
      const expires = invite.expiresAt.toISOString();
      return {
        code: invite.code,
        serverId: invite.serverId,
        conversationId: invite.conversationId,
        expires,
        expiresAt: expires,
        revoked: invite.revokedAt !== null,
        expired,
        uses: invite.uses,
        maxUses: invite.maxUses,
      };
    }),
  };
}

export async function getInvite(db: Database, code: string) {
  const rows = await db.select().from(invites).where(eq(invites.code, code)).limit(1);
  const invite = rows[0];
  if (!invite) throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
  const expired = invite.expiresAt.getTime() <= Date.now();
  if (expired) {
    throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "Invite link expired");
  }
  const exhausted = invite.maxUses !== null && invite.uses >= invite.maxUses;
  const expires = invite.expiresAt.toISOString();
  return {
    code: invite.code,
    serverId: invite.serverId,
    conversationId: invite.conversationId,
    expires,
    expiresAt: expires,
    revoked: invite.revokedAt !== null,
    expired: exhausted,
    uses: invite.uses,
    maxUses: invite.maxUses,
  };
}

async function grantAnnouncementsAccessInTx(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  serverId: string,
  account: string,
  role: "owner" | "admin" | "member",
): Promise<void> {
  const annConvs = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.serverId, serverId),
        eq(conversations.isAnnouncement, true),
        isNull(conversations.hiddenAt),
      ),
    );
  for (const conv of annConvs) {
    await tx
      .insert(acl)
      .values({ conversationId: conv.id, account, role })
      .onConflictDoUpdate({
        target: [acl.conversationId, acl.account],
        set: { role },
      });
  }
}

export async function joinInvite(db: Database, account: string, code: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(invites).where(eq(invites.code, code)).limit(1);
    const invite = rows[0];
    if (!invite) throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
    if (invite.revokedAt) throw new HttpError(410, ErrorCode.INVITE_REVOKED, "invite has been revoked");
    if (invite.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "Invite link expired");
    }
    if (invite.serverId) {
      const member = await tx
        .select()
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, invite.serverId), eq(serverMembers.account, account)))
        .limit(1);
      if (member[0]?.status === "member") {
        return {
          serverId: invite.serverId,
          conversationId: invite.conversationId,
          status: "member" as const,
        };
      }
    }
    const existing = await tx
      .select()
      .from(inviteRedemptions)
      .where(and(eq(inviteRedemptions.code, code), eq(inviteRedemptions.account, account)))
      .limit(1);
    if (existing[0]) {
      return {
        serverId: invite.serverId,
        conversationId: invite.conversationId,
        status: (invite.autoApprove ? "member" : "pending") as "member" | "pending",
      };
    }
    const claimed = await tx.execute(sql`
      UPDATE invites
      SET uses = uses + 1
      WHERE code = ${code}
        AND revoked_at IS NULL
        AND expires_at > now()
        AND (max_uses IS NULL OR uses < max_uses)
      RETURNING uses
    `);
    if ((claimed as unknown as Array<{ uses: number }>).length === 0) {
      throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "invite has no remaining uses");
    }
    const nextStatus = invite.autoApprove ? ("member" as const) : ("pending" as const);
    if (invite.serverId) {
      await tx
        .insert(serverMembers)
        .values({
          serverId: invite.serverId,
          account,
          role: "member",
          status: nextStatus,
        })
        .onConflictDoUpdate({
          target: [serverMembers.serverId, serverMembers.account],
          set: { status: nextStatus, role: "member" },
        });
      if (invite.autoApprove) {
        await grantAnnouncementsAccessInTx(tx, invite.serverId, account, "member");
      }
    }
    await tx.insert(inviteRedemptions).values({ code, account });
    return {
      serverId: invite.serverId,
      conversationId: invite.conversationId,
      status: nextStatus,
    };
  });
}

export async function pendingMembers(db: Database, serverId: string, account: string) {
  await requireServerAdmin(db, serverId, account);
  const rows = await db
    .select()
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.status, "pending")));
  return { accounts: rows.map((row) => row.account) };
}

export async function setMemberRole(
  db: Database,
  serverId: string,
  caller: string,
  account: string,
  role: string,
) {
  const actor = await requireServerAdmin(db, serverId, caller);
  const normalized = normalizeServerRole(role);
  await db.transaction(async (tx) => {
    const target = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
      .limit(1);
    if (normalized === "owner" && actor.role !== "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner may assign the owner role");
    }
    if (target[0]?.role === "owner" && actor.role !== "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner may modify the owner role");
    }
    await tx
      .insert(serverMembers)
      .values({ serverId, account, role: normalized, status: "member" })
      .onConflictDoUpdate({
        target: [serverMembers.serverId, serverMembers.account],
        set: { role: normalized, status: "member" },
      });
    await grantAnnouncementsAccessInTx(tx, serverId, account, normalized);
  });
}
