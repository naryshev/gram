import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  COMMUNITY_DESCRIPTION_MAX,
  COMMUNITY_ICON_MAX,
  ErrorCode,
  INVITE_DEFAULT_TTL_SECONDS,
  INVITE_MAX_TTL_SECONDS,
  isAccountId,
  MAX_PENDING_MEMBERS_PER_CONVERSATION,
  type Server,
  type ServerAvatarResponse,
  type ServerGroupSummary,
  type WsConversationDetachedEvent,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import {
  acl,
  channels,
  conversationPendingMembers,
  conversationReceipts,
  conversationRemovals,
  serverRemovals,
  conversations,
  inviteRedemptions,
  invites,
  serverMembers,
  servers,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";
import type { ApiRuntime } from "../runtime.js";
import type { WsHub } from "../ws/hub.js";
import { sanitizeConversationName } from "../relay/service.js";
import { conversationAvatarHash, validateConversationAvatar } from "../conversations/avatar.js";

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
  // Include both active server_members rows and any server owned directly by the account
  // (consistent with getServer), so freshly linked devices always see every community.
  const [memberships, owned] = await Promise.all([
    db
      .select({ serverId: serverMembers.serverId, role: serverMembers.role })
      .from(serverMembers)
      .where(and(eq(serverMembers.account, callerAccount), eq(serverMembers.status, "member"))),
    db
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.owner, callerAccount)),
  ]);
  const roleByServer = new Map<string, "owner" | "admin" | "member">();
  for (const m of memberships) {
    roleByServer.set(m.serverId, normalizeServerRole(m.role));
  }
  for (const row of owned) {
    if (!roleByServer.has(row.id)) {
      roleByServer.set(row.id, "owner");
    }
  }
  if (roleByServer.size === 0) return { servers: [] };

  const serverIds = [...roleByServer.keys()];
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
  hub?: WsHub,
): Promise<void> {
  const revoked = await db.transaction(async (tx) => {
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
      .select({ code: invites.code, targetConversationId: invites.targetConversationId })
      .from(invites)
      .where(eq(invites.serverId, serverId));
    const codes = serverInvites.map((i) => i.code);
    const targetIds = [
      ...new Set(
        serverInvites.flatMap((i) => (i.targetConversationId ? [i.targetConversationId] : [])),
      ),
    ];
    // Lock conversations before invites and pending rows, matching redemption and
    // pending completion (which locks the conversation before removing a pending row).
    await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        targetIds.length > 0
          ? or(eq(conversations.serverId, serverId), inArray(conversations.id, targetIds))
          : eq(conversations.serverId, serverId),
      )
      .orderBy(asc(conversations.id))
      .for("update");
    if (codes.length > 0) {
      await tx
        .select({ code: invites.code })
        .from(invites)
        .where(inArray(invites.code, codes))
        .for("update");
      await tx
        .delete(conversationPendingMembers)
        .where(inArray(conversationPendingMembers.inviteCode, codes));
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
      .select({ id: conversations.id, topicId: conversations.topicId })
      .from(conversations)
      .where(and(eq(conversations.serverId, serverId), eq(conversations.isAnnouncement, true)));
    const annIds = announcementConvs.map((c) => c.id);
    let revokedAnnouncements: Array<{ account: string; topicId: string }> = [];
    if (annIds.length > 0) {
      await tx
        .delete(conversationPendingMembers)
        .where(inArray(conversationPendingMembers.conversationId, annIds));
      const removed = await tx
        .delete(acl)
        .where(inArray(acl.conversationId, annIds))
        .returning({ conversationId: acl.conversationId, account: acl.account });
      const topicById = new Map(announcementConvs.map((c) => [c.id, c.topicId]));
      revokedAnnouncements = removed.map((row) => ({
        account: row.account,
        topicId: topicById.get(row.conversationId)!,
      }));
      await tx
        .update(conversations)
        .set({ hiddenAt: new Date(), serverId: null, channelId: null })
        .where(inArray(conversations.id, annIds));
    }

    // Detach remaining groups back to standalone so members do not lose their E2EE history.
    const detached = await tx
      .update(conversations)
      .set({ serverId: null, channelId: null })
      .where(eq(conversations.serverId, serverId))
      .returning({
        id: conversations.id,
        topicId: conversations.topicId,
        hiddenAt: conversations.hiddenAt,
      });

    await tx.delete(serverMembers).where(eq(serverMembers.serverId, serverId));
    await tx.delete(servers).where(eq(servers.id, serverId));
    return { revokedAnnouncements, detached: detached.filter((c) => c.hiddenAt === null) };
  });
  // General and attached groups become standalone and keep their members.
  // Notify former Announcements subscribers before dropping those subscriptions.
  try {
    if (hub && revoked.detached.length > 0) {
      const former = new Map<string, Set<string>>();
      for (const entry of revoked.revokedAnnouncements) {
        let members = former.get(entry.topicId);
        if (!members) {
          members = new Set();
          former.set(entry.topicId, members);
        }
        members.add(entry.account);
      }
      await publishDetachedConversations(
        db,
        hub,
        serverId,
        revoked.detached,
        [...former].map(([topicId, members]) => ({ topicId, members })),
      );
    }
  } finally {
    for (const entry of revoked.revokedAnnouncements) {
      hub?.unsubscribeAccount(entry.account, entry.topicId);
    }
  }
}

type DetachedConversation = { id: string; topicId: string };
type AnnouncementRecipients = { topicId: string; members: ReadonlySet<string> };

/** Called only after commit. Rechecks current ACLs before notifying subscribers. */
async function publishDetachedConversations(
  db: Database,
  hub: WsHub,
  serverId: string,
  detached: readonly DetachedConversation[],
  formerAnnouncements?: readonly AnnouncementRecipients[],
): Promise<void> {
  if (detached.length === 0) return;
  const announcementConvs = formerAnnouncements
    ? []
    : await db
        .select({ id: conversations.id, topicId: conversations.topicId })
        .from(conversations)
        .where(
          and(
            eq(conversations.serverId, serverId),
            eq(conversations.isAnnouncement, true),
            isNull(conversations.hiddenAt),
          ),
        );
  const ids = [...detached, ...announcementConvs].map((c) => c.id);
  const rows = await db
    .select({ conversationId: acl.conversationId, account: acl.account })
    .from(acl)
    .where(inArray(acl.conversationId, ids));
  const byConversation = new Map<string, Set<string>>();
  for (const row of rows) {
    let members = byConversation.get(row.conversationId);
    if (!members) {
      members = new Set();
      byConversation.set(row.conversationId, members);
    }
    members.add(row.account);
  }
  const announcements: readonly AnnouncementRecipients[] =
    formerAnnouncements ??
    announcementConvs.map((c) => ({
      topicId: c.topicId,
      members: byConversation.get(c.id) ?? new Set<string>(),
    }));
  for (const c of detached) {
    const event: WsConversationDetachedEvent = {
      type: "conversation_detached",
      conversationId: c.id,
      topicId: c.topicId,
      serverId,
    };
    hub.publishConversationDetached(event, byConversation.get(c.id) ?? new Set(), announcements);
  }
}

async function revokeCommunityAccessInTx(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  serverId: string,
  account: string,
  action: "leave" | "kick",
): Promise<{ revokedTopics: string[]; detached: DetachedConversation[] }> {
  await tx
    .delete(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));
  if (action === "kick") {
    await tx
      .insert(serverRemovals)
      .values({ serverId, account, removedAt: sql`now()` })
      .onConflictDoUpdate({
        target: [serverRemovals.serverId, serverRemovals.account],
        set: { removedAt: sql`now()` },
      });
  }

  // The caller holds the community row lock. Lock conversations as attach/detach and ACL changes do.
  const communityConvs = await tx
    .select({
      id: conversations.id,
      topicId: conversations.topicId,
      isAnnouncement: conversations.isAnnouncement,
      hiddenAt: conversations.hiddenAt,
    })
    .from(conversations)
    .where(eq(conversations.serverId, serverId))
    .orderBy(conversations.id)
    .for("update");
  const [community] = await tx
    .select({
      announcementsConversationId: servers.announcementsConversationId,
      generalConversationId: servers.generalConversationId,
    })
    .from(servers)
    .where(eq(servers.id, serverId))
    .limit(1);
  // Only a voluntary leave keeps groups owned by the departing account.
  // A kick revokes every community conversation, including groups the kicked account owns.
  const ownedRows = await tx
    .select({ conversationId: acl.conversationId })
    .from(acl)
    .innerJoin(conversations, eq(conversations.id, acl.conversationId))
    .where(
      and(
        eq(conversations.serverId, serverId),
        eq(acl.account, account),
        eq(acl.role, "owner"),
      ),
    );
  const owned = new Set(
    action === "leave" ? ownedRows.map((row) => row.conversationId) : [],
  );
  const detached = communityConvs.filter(
    (c) =>
      owned.has(c.id) &&
      !c.isAnnouncement &&
      c.id !== community?.announcementsConversationId &&
      c.id !== community?.generalConversationId,
  );
  const detachedIds = new Set(detached.map((c) => c.id));
  if (detachedIds.size > 0) {
    // Keep groups owned by the voluntarily leaving account as standalone groups, with all ACL and receipts.
    await tx
      .update(conversations)
      .set({ serverId: null, channelId: null })
      .where(inArray(conversations.id, [...detachedIds]));
  }

  // Revoke every remaining community conversation: Announcements, General and other groups.
  const revoked = communityConvs.filter((c) => !detachedIds.has(c.id));
  if (revoked.length > 0) {
    const ids = revoked.map((c) => c.id);
    const removedAcl = await tx
      .delete(acl)
      .where(and(inArray(acl.conversationId, ids), eq(acl.account, account)))
      .returning({ conversationId: acl.conversationId });
    for (const row of removedAcl) {
      await tx
        .insert(conversationRemovals)
        .values({ conversationId: row.conversationId, account, removedAt: sql`now()` })
        .onConflictDoUpdate({
          target: [conversationRemovals.conversationId, conversationRemovals.account],
          set: { removedAt: sql`now()` },
        });
    }
    await tx
      .delete(conversationReceipts)
      .where(
        and(
          inArray(conversationReceipts.conversationId, ids),
          eq(conversationReceipts.account, account),
        ),
      );
  }

  // Clear pending group join requests in this community.
  const serverConvs = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.serverId, serverId));
  if (serverConvs.length > 0) {
    await tx.delete(conversationPendingMembers).where(
      and(
        inArray(
          conversationPendingMembers.conversationId,
          serverConvs.map((c) => c.id),
        ),
        eq(conversationPendingMembers.account, account),
      ),
    );
  }
  return {
    revokedTopics: revoked.map((c) => c.topicId),
    detached: detached
      .filter((c) => c.hiddenAt === null)
      .map((c) => ({ id: c.id, topicId: c.topicId })),
  };
}

export async function leaveServer(
  db: Database,
  serverId: string,
  callerAccount: string,
  hub?: WsHub,
): Promise<void> {
  const topics = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`);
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
    return revokeCommunityAccessInTx(tx, serverId, callerAccount, "leave");
  });
  for (const topicId of topics.revokedTopics) hub?.unsubscribeAccount(callerAccount, topicId);
  if (hub) await publishDetachedConversations(db, hub, serverId, topics.detached);
}

export async function removeServerMember(
  db: Database,
  serverId: string,
  callerAccount: string,
  targetAccount: string,
  hub?: WsHub,
): Promise<void> {
  const topics = await db.transaction(async (tx) => {
    const locked = await tx.execute(sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`);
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
    if (target.role === "admin") {
      throw new HttpError(
        403,
        ErrorCode.FORBIDDEN,
        "community admins cannot be removed; the owner must demote the admin first",
      );
    }
    return revokeCommunityAccessInTx(tx, serverId, targetAccount, "kick");
  });
  for (const topicId of topics.revokedTopics) hub?.unsubscribeAccount(targetAccount, topicId);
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
    const locked = await tx.execute(
      sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    if ((locked as unknown as Array<{ id: string }>).length === 0) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    // C5: every initial member must be an active member of this community.
    const memberRows = await tx
      .select({ account: serverMembers.account, status: serverMembers.status, role: serverMembers.role })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), inArray(serverMembers.account, unique)));
    // Re-check the caller's role under the server lock: it may have changed since the initial check.
    const caller = memberRows.find((row) => row.account === callerAccount);
    if (
      !caller ||
      caller.status !== "member" ||
      (caller.role !== "owner" && caller.role !== "admin")
    ) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const activeMembers = new Set(
      memberRows.filter((row) => row.status === "member").map((row) => row.account),
    );
    if (unique.some((acct) => !activeMembers.has(acct))) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        "every initial group member must be an active community member",
      );
    }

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
    const serverRows = await tx
      .select({ generalConversationId: servers.generalConversationId })
      .from(servers)
      .where(eq(servers.id, serverId))
      .limit(1);
    if (serverRows[0]?.generalConversationId === conversationId) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        "cannot remove the community General group",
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

export const COMMUNITY_INVITE_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const COMMUNITY_INVITE_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const COMMUNITY_INVITE_DEFAULT_MAX_USES = 25;
export const COMMUNITY_INVITE_MAX_USES_CAP = 100;

function resolveCommunityInviteExpiry(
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
    expiresAt = new Date(now + COMMUNITY_INVITE_DEFAULT_TTL_MS);
  }
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invite expiry must be in the future");
  }
  if (expiresAt.getTime() - now > COMMUNITY_INVITE_MAX_TTL_MS) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "community invite expiry cannot exceed 7 days");
  }
  return expiresAt;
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
    targetConversationId?: string;
  },
  options: { communityEndpoint?: boolean } = {},
) {
  if (input.targetConversationId !== undefined && !options.communityEndpoint) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "targetConversationId is only available on POST /v1/servers/:id/invites",
    );
  }
  if (!input.serverId && !input.conversationId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "serverId or conversationId is required");
  }
  if (input.serverId && input.targetConversationId !== undefined) {
    await requireTargetInviteCreator(db, input.serverId, input.targetConversationId, account);
  } else if (input.serverId) {
    await requireServerAdmin(db, input.serverId, account);
  }
  if (input.conversationId) await requireConversationAdmin(db, input.conversationId, account);
  const community = Boolean(options.communityEndpoint);
  if (!community && input.autoApprove === true) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "autoApprove is only available on POST /v1/servers/:id/invites",
    );
  }
  let expiresAt: Date;
  let maxUses: number | null;
  let autoApprove: boolean;
  if (community) {
    expiresAt = resolveCommunityInviteExpiry(input);
    maxUses = input.maxUses ?? COMMUNITY_INVITE_DEFAULT_MAX_USES;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > COMMUNITY_INVITE_MAX_USES_CAP) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        `maxUses must be between 1 and ${COMMUNITY_INVITE_MAX_USES_CAP}`,
      );
    }
    // Community invites auto-approve by default; admins may require approval instead.
    autoApprove = input.autoApprove !== false;
  } else {
    expiresAt = resolveInviteExpiry(input);
    maxUses = input.maxUses ?? null;
    autoApprove = false;
  }
  const code = inviteCode();
  try {
    await db.insert(invites).values({
    code,
    serverId: input.serverId ?? null,
    conversationId: input.conversationId ?? null,
    expiresAt,
    createdBy: account,
    maxUses,
    uses: 0,
    autoApprove,
    targetConversationId: input.targetConversationId ?? null,
    });
  } catch (cause) {
    // C6: the community (or target) disappeared between the authorization check and the insert.
    const codeName =
      (cause as { code?: string; cause?: { code?: string } }).code ??
      (cause as { cause?: { code?: string } }).cause?.code;
    if (codeName === "23503") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    throw cause;
  }
  const expires = expiresAt.toISOString();
  return {
    code,
    expires,
    expiresAt: expires,
    ...(input.targetConversationId !== undefined
      ? { targetConversationId: input.targetConversationId }
      : {}),
  };
}

/**
 * Targeted community invites: the creator must be an active community member and an
 * owner or admin of the target group (the same ACL rule as adding pending members).
 * Every rejection is the same 403 so callers learn nothing about other conversations.
 */
async function requireTargetInviteCreator(
  db: Database,
  serverId: string,
  targetConversationId: string,
  account: string,
): Promise<void> {
  const denied = () => new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
  const member = await db
    .select({ status: serverMembers.status })
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
    .limit(1);
  if (!member[0] || member[0].status !== "member") throw denied();
  const rows = await db
    .select({
      serverId: conversations.serverId,
      kind: conversations.kind,
      isAnnouncement: conversations.isAnnouncement,
      hiddenAt: conversations.hiddenAt,
      role: acl.role,
    })
    .from(conversations)
    .leftJoin(acl, and(eq(acl.conversationId, conversations.id), eq(acl.account, account)))
    .where(eq(conversations.id, targetConversationId))
    .limit(1);
  const target = rows[0];
  if (
    !target ||
    target.serverId !== serverId ||
    target.kind !== "group" ||
    target.isAnnouncement ||
    target.hiddenAt !== null ||
    (target.role !== "owner" && target.role !== "admin")
  ) {
    throw denied();
  }
}

export async function revokeServerInvite(
  db: Database,
  serverId: string,
  code: string,
  account: string,
): Promise<void> {
  // C2: community admins may revoke any community invite; the creator may revoke their own.
  const own = await db
    .select({ createdBy: invites.createdBy })
    .from(invites)
    .where(and(eq(invites.code, code), eq(invites.serverId, serverId)))
    .limit(1);
  if (!own[0] || own[0].createdBy !== account) {
    await requireServerAdmin(db, serverId, account);
  } else {
    await requireServerMember(db, serverId, account);
  }
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(invites)
      .set({ revokedAt: sql`COALESCE(${invites.revokedAt}, now())` })
      .where(and(eq(invites.code, code), eq(invites.serverId, serverId)))
      .returning({ code: invites.code });
    if (updated.length === 0) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
    }
    // Drop pending group entries created by this invite that have not been completed.
    await tx
      .delete(conversationPendingMembers)
      .where(eq(conversationPendingMembers.inviteCode, code));
  });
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
        ...(invite.targetConversationId
          ? { targetConversationId: invite.targetConversationId }
          : {}),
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
    ...(invite.targetConversationId ? { targetConversationId: invite.targetConversationId } : {}),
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

type InviteTargetTx = Parameters<Parameters<Database["transaction"]>[0]>[0];

type InviteTargetOutcome = "member" | "pending" | "skipped";

/**
 * After a community invite redeem, place the joiner on the target group's pending
 * path (the same queue as POST /v1/conversations/:id/pending; an admin device later
 * completes the MLS add). The community row is already locked FOR UPDATE; the target
 * conversation is locked next, matching attach/detach lock order. The target is
 * re-checked here: if it was deleted, hidden, detached or moved, or is no longer an
 * attached group or General, the community join stands and the group is skipped.
 */
async function addInviteTargetInTx(
  tx: InviteTargetTx,
  serverId: string,
  targetConversationId: string,
  account: string,
  invitedBy: string,
  communityStatus: "member" | "pending",
  invite: { code: string; createdAt: Date },
): Promise<InviteTargetOutcome> {
  const locked = await tx.execute(
    sql`SELECT id, kind, server_id, is_announcement, hidden_at FROM conversations WHERE id = ${targetConversationId} FOR UPDATE`,
  );
  const conv = (
    locked as unknown as Array<{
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
    return "skipped";
  }
  // A joiner still awaiting community approval is not added to the group yet.
  if (communityStatus !== "member") return "skipped";

  // B1: under the target lock, the invite creator must still be an active community
  // member and still an owner or admin of the target group.
  const creatorMembership = await tx
    .select({ status: serverMembers.status })
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, invitedBy)))
    .limit(1);
  if (!creatorMembership[0] || creatorMembership[0].status !== "member") return "skipped";
  const creatorAcl = await tx
    .select({ role: acl.role })
    .from(acl)
    .where(and(eq(acl.conversationId, targetConversationId), eq(acl.account, invitedBy)))
    .limit(1);
  if (!creatorAcl[0] || (creatorAcl[0].role !== "owner" && creatorAcl[0].role !== "admin")) {
    return "skipped";
  }

  // B2: a joiner removed from this group after the invite was created is not re-queued.
  const removal = await tx
    .select({ removedAt: conversationRemovals.removedAt })
    .from(conversationRemovals)
    .where(
      and(
        eq(conversationRemovals.conversationId, targetConversationId),
        eq(conversationRemovals.account, account),
      ),
    )
    .limit(1);
  if (removal[0] && removal[0].removedAt.getTime() > invite.createdAt.getTime()) {
    return "skipped";
  }

  const existingMember = await tx
    .select({ account: acl.account })
    .from(acl)
    .where(and(eq(acl.conversationId, targetConversationId), eq(acl.account, account)))
    .limit(1);
  if (existingMember[0]) return "member";

  const pending = await tx
    .select({ account: conversationPendingMembers.account })
    .from(conversationPendingMembers)
    .where(eq(conversationPendingMembers.conversationId, targetConversationId));
  if (pending.some((row) => row.account === account)) return "pending";
  if (pending.length >= MAX_PENDING_MEMBERS_PER_CONVERSATION) return "skipped";

  await tx
    .insert(conversationPendingMembers)
    .values({
      conversationId: targetConversationId,
      account,
      invitedBy,
      inviteCode: invite.code,
    })
    .onConflictDoNothing();
  return "pending";
}

export async function joinInvite(db: Database, account: string, code: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(invites).where(eq(invites.code, code)).limit(1);
    const invite = rows[0];
    if (!invite) throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
    let found = invite;
    const finish = async (status: "member" | "pending") => {
      const base = {
        serverId: found.serverId,
        conversationId: found.conversationId,
        status,
      };
      if (!found.serverId || !found.targetConversationId) return base;
      const targetGroup = await addInviteTargetInTx(
        tx,
        found.serverId,
        found.targetConversationId,
        account,
        found.createdBy,
        status,
        { code: found.code, createdAt: found.createdAt },
      );
      return { ...base, targetConversationId: found.targetConversationId, targetGroup };
    };
    const revoked = () =>
      new HttpError(410, ErrorCode.INVITE_REVOKED, "invite has been revoked");
    if (invite.revokedAt) throw revoked();
    if (invite.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "Invite link expired");
    }
    let currentStatus: string | undefined;
    if (invite.serverId) {
      // Serialize joins/rejoins for this community with leave/remove/role changes.
      await tx.execute(sql`SELECT id FROM servers WHERE id = ${invite.serverId} FOR UPDATE`);
      if (invite.targetConversationId) {
        await tx.execute(
          sql`SELECT id FROM conversations WHERE id = ${invite.targetConversationId} FOR UPDATE`,
        );
      }
      // C3: lock and re-read the invite after the locks, on first and repeat redeems,
      // so revocation and the pending purge serialize with every redemption.
      const fresh = await tx
        .select()
        .from(invites)
        .where(eq(invites.code, code))
        .limit(1)
        .for("update");
      if (!fresh[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
      found = fresh[0];
      if (found.revokedAt) throw revoked();
      if (found.expiresAt.getTime() <= Date.now()) {
        throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "Invite link expired");
      }

      // A joiner kicked from this community after the invite was created cannot use it.
      // This applies to every community invite, targeted or untargeted.
      const kick = await tx
        .select({ removedAt: serverRemovals.removedAt })
        .from(serverRemovals)
        .where(
          and(eq(serverRemovals.serverId, invite.serverId), eq(serverRemovals.account, account)),
        )
        .limit(1);
      if (kick[0] && kick[0].removedAt.getTime() > found.createdAt.getTime()) throw revoked();

      const member = await tx
        .select()
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, invite.serverId), eq(serverMembers.account, account)))
        .limit(1);
      currentStatus = member[0]?.status;
    }

    // B3: only a targeted invite whose creator is currently a community owner or admin
    // may auto-approve community membership.
    let autoApprove = found.autoApprove;
    if (found.serverId && found.targetConversationId && autoApprove) {
      const creator = await tx
        .select({ role: serverMembers.role, status: serverMembers.status })
        .from(serverMembers)
        .where(
          and(
            eq(serverMembers.serverId, found.serverId),
            eq(serverMembers.account, found.createdBy),
          ),
        )
        .limit(1);
      const creatorIsCommunityAdmin =
        creator[0]?.status === "member" &&
        (creator[0].role === "owner" || creator[0].role === "admin");
      if (!creatorIsCommunityAdmin) autoApprove = false;
    }

    const prior = await tx
      .select()
      .from(inviteRedemptions)
      .where(and(eq(inviteRedemptions.code, code), eq(inviteRedemptions.account, account)))
      .limit(1);

    if (found.serverId && currentStatus === "member") {
      // C1: an existing member redeeming a targeted link consumes a use once, and an
      // exhausted targeted link is rejected for everyone.
      if (found.targetConversationId) {
        if (found.maxUses !== null && found.uses >= found.maxUses) {
          throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "invite has no remaining uses");
        }
        if (!prior[0]) {
          const claimedExisting = await tx.execute(sql`
            UPDATE invites
            SET uses = uses + 1
            WHERE code = ${code}
              AND revoked_at IS NULL
              AND expires_at > now()
              AND (max_uses IS NULL OR uses < max_uses)
            RETURNING uses
          `);
          if ((claimedExisting as unknown as Array<{ uses: number }>).length === 0) {
            throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "invite has no remaining uses");
          }
          await tx.insert(inviteRedemptions).values({ code, account }).onConflictDoNothing();
        }
      }
      return finish("member" as const);
    }

    if (prior[0]) {
      if (!found.serverId) {
        return finish((autoApprove ? "member" : "pending") as "member" | "pending");
      }
      if (currentStatus === "pending") {
        // Still awaiting approval: report the real status instead of claiming membership.
        if (!autoApprove) {
          return finish("pending" as const);
        }
        await tx
          .update(serverMembers)
          .set({ status: "member", role: "member" })
          .where(
            and(eq(serverMembers.serverId, found.serverId), eq(serverMembers.account, account)),
          );
        await grantAnnouncementsAccessInTx(tx, found.serverId, account, "member");
        return finish("member" as const);
      }
      // The account left or was removed after redeeming. Re-admit only if the invite
      // is still valid, consuming another use; otherwise fail clearly.
      const reclaimed = await tx.execute(sql`
        UPDATE invites
        SET uses = uses + 1
        WHERE code = ${code}
          AND revoked_at IS NULL
          AND expires_at > now()
          AND (max_uses IS NULL OR uses < max_uses)
        RETURNING uses
      `);
      if ((reclaimed as unknown as Array<{ uses: number }>).length === 0) {
        throw new HttpError(
          410,
          ErrorCode.INVITE_EXPIRED,
          "invite has no remaining uses; ask a community admin for a new invite",
        );
      }
      const rejoinStatus = autoApprove ? ("member" as const) : ("pending" as const);
      await tx
        .insert(serverMembers)
        .values({ serverId: found.serverId, account, role: "member", status: rejoinStatus })
        .onConflictDoUpdate({
          target: [serverMembers.serverId, serverMembers.account],
          set: { status: rejoinStatus, role: "member" },
        });
      if (autoApprove) {
        await grantAnnouncementsAccessInTx(tx, found.serverId, account, "member");
      }
      return finish(rejoinStatus);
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
    const nextStatus = autoApprove ? ("member" as const) : ("pending" as const);
    if (found.serverId) {
      await tx
        .insert(serverMembers)
        .values({
          serverId: found.serverId,
          account,
          role: "member",
          status: nextStatus,
        })
        .onConflictDoUpdate({
          target: [serverMembers.serverId, serverMembers.account],
          set: { status: nextStatus, role: "member" },
        });
      if (autoApprove) {
        await grantAnnouncementsAccessInTx(tx, found.serverId, account, "member");
      }
    }
    await tx.insert(inviteRedemptions).values({ code, account });
    return finish(nextStatus);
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
  await requireServerAdmin(db, serverId, caller);
  const normalized = normalizeServerRole(role);
  // Ownership transfer is out of scope: never create or reassign the owner role here.
  if (normalized === "owner") {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "the owner role cannot be assigned; ownership transfer is not supported",
    );
  }
  await db.transaction(async (tx) => {
    // Serialize with leave/remove/delete and announcement posting.
    const locked = await tx.execute(
      sql`SELECT id FROM servers WHERE id = ${serverId} FOR UPDATE`,
    );
    if ((locked as unknown as Array<{ id: string }>).length === 0) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    // Re-read the actor under the lock so a concurrent demotion is observed.
    const actorRows = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, caller)))
      .limit(1);
    const actor = actorRows[0];
    if (!actor || actor.status !== "member" || (actor.role !== "owner" && actor.role !== "admin")) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, ACCESS_DENIED_MESSAGE);
    }
    const target = await tx
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
      .limit(1);
    const existing = target[0];
    // Only existing rows (active or pending) may be changed; never insert a new member here.
    if (!existing || (existing.status !== "member" && existing.status !== "pending")) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "member not found in community");
    }
    if (existing.role === "owner") {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "the community owner role cannot be changed");
    }
    // Only the owner may demote an admin, unless an admin demotes themselves.
    if (
      existing.role === "admin" &&
      normalized !== "admin" &&
      actor.role !== "owner" &&
      account !== caller
    ) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner can demote another admin");
    }
    await tx
      .update(serverMembers)
      .set({ role: normalized, status: "member" })
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));
    // The row now exists and is active (pending members are approved by this call).
    await grantAnnouncementsAccessInTx(tx, serverId, account, normalized);
    // Only an explicit admin approval of a pending member clears a community kick.
    if (existing.status === "pending") {
      await tx
        .delete(serverRemovals)
        .where(and(eq(serverRemovals.serverId, serverId), eq(serverRemovals.account, account)));
    }
  });
}
