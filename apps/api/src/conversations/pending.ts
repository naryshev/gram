import { and, eq, sql } from "drizzle-orm";
import {
  ErrorCode,
  isAccountId,
  MAX_PENDING_MEMBERS_PER_CONVERSATION,
  type ConversationPendingAddResponse,
  type ConversationPendingCompleteResponse,
  type ConversationPendingRemoveResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, conversationPendingMembers, conversationRemovals, conversations } from "../db/schema.js";
import { HttpError } from "../errors.js";

const PENDING_FORBIDDEN_MESSAGE = "only owners or admins may manage pending members";

type DbOrTx = Pick<Database, "select" | "insert" | "delete" | "execute">;

async function requireConversationAdminForPending(
  db: DbOrTx,
  conversationId: string,
  caller: string,
): Promise<{ id: string; kind: string }> {
  const membership = await db
    .select({ role: acl.role })
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, caller)))
    .limit(1);
  if (!membership[0] || (membership[0].role !== "owner" && membership[0].role !== "admin")) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, PENDING_FORBIDDEN_MESSAGE);
  }
  const existing = await db
    .select({ id: conversations.id, kind: conversations.kind, hiddenAt: conversations.hiddenAt })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!existing[0] || existing[0].hiddenAt) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, PENDING_FORBIDDEN_MESSAGE);
  }
  if (existing[0].kind === "dm") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "DMs do not support pending members");
  }
  return { id: existing[0].id, kind: existing[0].kind };
}

export async function addPendingMember(
  db: Database,
  conversationId: string,
  caller: string,
  account: string,
): Promise<ConversationPendingAddResponse> {
  if (!isAccountId(account)) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }
  return db.transaction(async (tx) => {
    await requireConversationAdminForPending(tx, conversationId, caller);
    // Lock the conversation row so concurrent pending adds cannot race past the per-conversation cap.
    await tx.execute(sql`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`);
    await requireConversationAdminForPending(tx, conversationId, caller);

    const alreadyMember = await tx
      .select({ account: acl.account })
      .from(acl)
      .where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)))
      .limit(1);
    if (alreadyMember[0]) {
      throw new HttpError(
        409,
        ErrorCode.CONFLICT,
        "account is already a member of this conversation",
      );
    }

    const existingPending = await tx
      .select({
        account: conversationPendingMembers.account,
        invitedBy: conversationPendingMembers.invitedBy,
        createdAt: conversationPendingMembers.createdAt,
      })
      .from(conversationPendingMembers)
      .where(
        and(
          eq(conversationPendingMembers.conversationId, conversationId),
          eq(conversationPendingMembers.account, account),
        ),
      )
      .limit(1);
    if (existingPending[0]) {
      return {
        conversationId,
        account: existingPending[0].account,
        invitedBy: existingPending[0].invitedBy,
        createdAt: existingPending[0].createdAt.toISOString(),
        created: false,
      };
    }

    const countRows = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(conversationPendingMembers)
      .where(eq(conversationPendingMembers.conversationId, conversationId));
    const currentCount = Number(countRows[0]?.count ?? 0);
    if (currentCount >= MAX_PENDING_MEMBERS_PER_CONVERSATION) {
      throw new HttpError(
        400,
        ErrorCode.INVALID_REQUEST,
        `pending member limit (${MAX_PENDING_MEMBERS_PER_CONVERSATION}) reached for this conversation`,
      );
    }

    const inserted = await tx
      .insert(conversationPendingMembers)
      .values({ conversationId, account, invitedBy: caller, adminAdded: true })
      .returning({
        account: conversationPendingMembers.account,
        invitedBy: conversationPendingMembers.invitedBy,
        createdAt: conversationPendingMembers.createdAt,
      });
    const row = inserted[0]!;
    return {
      conversationId,
      account: row.account,
      invitedBy: row.invitedBy,
      createdAt: row.createdAt.toISOString(),
      created: true,
    };
  });
}

export async function removePendingMember(
  db: Database,
  conversationId: string,
  caller: string,
  account: string,
): Promise<ConversationPendingRemoveResponse> {
  if (!isAccountId(account)) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }
  await requireConversationAdminForPending(db, conversationId, caller);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`);
    await requireConversationAdminForPending(tx, conversationId, caller);
    const deleted = await tx
      .delete(conversationPendingMembers)
      .where(
        and(
          eq(conversationPendingMembers.conversationId, conversationId),
          eq(conversationPendingMembers.account, account),
        ),
      )
      .returning({ account: conversationPendingMembers.account });
    if (deleted.length > 0) {
      await tx
        .insert(conversationRemovals)
        .values({ conversationId, account, removedAt: sql`now()` })
        .onConflictDoUpdate({
          target: [conversationRemovals.conversationId, conversationRemovals.account],
          set: { removedAt: sql`now()` },
        });
    }
    return {
      conversationId,
      account,
      removed: deleted.length > 0,
    };
  });
}

/**
 * Complete a pending invite after the MLS add commits.
 *
 * Security semantics:
 * - Caller must be an active owner or admin on the conversation ACL (a demoted or removed
 *   inviter cannot add anyone to ACL).
 * - Inside one transaction, removes the pending row and only if it existed adds the account
 *   to ACL with role 'member' (onConflictDoNothing).
 * - If the account was never pending and is not already on ACL, returns 404 without modifying ACL.
 * - If the account is already on ACL (e.g. idempotent retry), returns 200 without modifying ACL.
 */
export async function completePendingMember(
  db: Database,
  conversationId: string,
  caller: string,
  account: string,
): Promise<ConversationPendingCompleteResponse> {
  if (!isAccountId(account)) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }
  return db.transaction(async (tx) => {
    // Reject unauthorized callers before they can take a lock on this conversation.
    await requireConversationAdminForPending(tx, conversationId, caller);
    await tx.execute(sql`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`);
    // Re-check under the same lock as updateAcl: the caller may have been removed or
    // demoted, or the conversation hidden, while waiting.
    await requireConversationAdminForPending(tx, conversationId, caller);

    const pending = await tx
      .select({
        account: conversationPendingMembers.account,
        adminAdded: conversationPendingMembers.adminAdded,
      })
      .from(conversationPendingMembers)
      .where(
        and(
          eq(conversationPendingMembers.conversationId, conversationId),
          eq(conversationPendingMembers.account, account),
        ),
      )
      .limit(1);
    const deleted = pending[0]
      ? await tx
          .delete(conversationPendingMembers)
          .where(
            and(
              eq(conversationPendingMembers.conversationId, conversationId),
              eq(conversationPendingMembers.account, account),
            ),
          )
          .returning({ account: conversationPendingMembers.account })
      : [];

    if (deleted.length > 0) {
      await tx
        .insert(acl)
        .values({ conversationId, account, role: "member" })
        .onConflictDoNothing();
      // Self-joins and link joins are completed automatically by the client.
      // Only an explicit admin/owner pending add clears an earlier removal.
      if (pending[0]?.adminAdded) {
        await tx
          .delete(conversationRemovals)
          .where(
            and(
              eq(conversationRemovals.conversationId, conversationId),
              eq(conversationRemovals.account, account),
            ),
          );
      }
      return { conversationId, account, completed: true };
    }

    const alreadyMember = await tx
      .select({ account: acl.account })
      .from(acl)
      .where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)))
      .limit(1);
    if (alreadyMember[0]) {
      return { conversationId, account, completed: true };
    }

    throw new HttpError(404, ErrorCode.NOT_FOUND, "pending invite not found");
  });
}
