import { and, eq, sql } from "drizzle-orm";
import { ErrorCode, INVITE_DEFAULT_TTL_SECONDS, INVITE_MAX_TTL_SECONDS } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, inviteRedemptions, invites, serverMembers, servers } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";

const DEFAULT_TTL_MS = INVITE_DEFAULT_TTL_SECONDS * 1000;
const MAX_TTL_MS = INVITE_MAX_TTL_SECONDS * 1000;

export function resolveInviteExpiry(
  input: { expiresAt?: string; ttlSeconds?: number },
  now = Date.now(),
): Date {
  let expiresAt: Date;
  if (input.expiresAt) {
    expiresAt = new Date(input.expiresAt);
  } else if (input.ttlSeconds !== undefined) {
    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds <= 0) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invite TTL must be a positive number of seconds");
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

export async function createServer(
  db: Database,
  owner: string,
  input: { name: string; icon?: string },
) {
  const id = randomNonce();
  await db.insert(servers).values({ id, name: input.name, icon: input.icon ?? null, owner });
  await db.insert(serverMembers).values({
    serverId: id,
    account: owner,
    role: "owner",
    status: "member",
  });
  return { id, name: input.name, ...(input.icon ? { icon: input.icon } : {}), owner };
}

export async function getServer(db: Database, id: string, callerAccount?: string) {
  const rows = await db.select().from(servers).where(eq(servers.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new HttpError(404, ErrorCode.NOT_FOUND, "server not found");
  if (!row.isPublic) {
    if (!callerAccount) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "server is private");
    }
    if (row.owner !== callerAccount) {
      const member = await db
        .select()
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, id), eq(serverMembers.account, callerAccount)))
        .limit(1);
      if (!member[0] || member[0].status !== "member") {
        throw new HttpError(403, ErrorCode.FORBIDDEN, "server is private");
      }
    }
  }
  return { id: row.id, name: row.name, ...(row.icon ? { icon: row.icon } : {}), owner: row.owner };
}

export async function requireServerAdmin(db: Database, serverId: string, account: string) {
  const rows = await db
    .select()
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
    .limit(1);
  const member = rows[0];
  if (!member || member.status !== "member" || (member.role !== "owner" && member.role !== "admin")) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "only owners or admins may manage invites");
  }
  return member;
}

async function requireConversationAdmin(db: Database, conversationId: string, account: string) {
  const rows = await db
    .select()
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)))
    .limit(1);
  const member = rows[0];
  if (!member || (member.role !== "owner" && member.role !== "admin")) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "only conversation owners or admins may create invites");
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
  });
  const expires = expiresAt.toISOString();
  return { code, expires, expiresAt: expires };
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

export async function joinInvite(db: Database, account: string, code: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(invites).where(eq(invites.code, code)).limit(1);
    const invite = rows[0];
    if (!invite) throw new HttpError(404, ErrorCode.NOT_FOUND, "invite not found");
    if (invite.revokedAt) throw new HttpError(410, ErrorCode.INVITE_REVOKED, "invite has been revoked");
    if (invite.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(410, ErrorCode.INVITE_EXPIRED, "Invite link expired");
    }
    const existing = await tx
      .select()
      .from(inviteRedemptions)
      .where(and(eq(inviteRedemptions.code, code), eq(inviteRedemptions.account, account)))
      .limit(1);
    if (existing[0]) {
      return { serverId: invite.serverId, conversationId: invite.conversationId, status: "pending" as const };
    }
    if (invite.serverId) {
      const member = await tx
        .select()
        .from(serverMembers)
        .where(and(eq(serverMembers.serverId, invite.serverId), eq(serverMembers.account, account)))
        .limit(1);
      if (member[0]?.status === "member") {
        return { serverId: invite.serverId, conversationId: invite.conversationId, status: "member" as const };
      }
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
    if (invite.serverId) {
      await tx
        .insert(serverMembers)
        .values({
          serverId: invite.serverId,
          account,
          role: "member",
          status: "pending",
        })
        .onConflictDoUpdate({
          target: [serverMembers.serverId, serverMembers.account],
          set: { status: "pending", role: "member" },
        });
    }
    await tx.insert(inviteRedemptions).values({ code, account });
    return {
      serverId: invite.serverId,
      conversationId: invite.conversationId,
      status: "pending" as const,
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
  const target = await db
    .select()
    .from(serverMembers)
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)))
    .limit(1);
  if (role === "owner" && actor.role !== "owner") {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner may assign the owner role");
  }
  if (target[0]?.role === "owner" && actor.role !== "owner") {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "only the owner may modify the owner role");
  }
  await db
    .update(serverMembers)
    .set({ role, status: "member" })
    .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));
}
