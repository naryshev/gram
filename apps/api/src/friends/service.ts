import { randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  ErrorCode,
  FRIEND_REQUEST_INTRO_MAX,
  isAccountId,
  type FriendRequest,
  type FriendRequestsListResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { friendRequests } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { createDm, dmPairKey } from "../relay/service.js";
import type { ApiRuntime } from "../runtime.js";

type FriendRequestRow = typeof friendRequests.$inferSelect;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export const FRIEND_REQUESTS_PER_HOUR = 20;

function toDto(row: FriendRequestRow): FriendRequest {
  return {
    id: row.id,
    fromAccount: row.fromAccount,
    toAccount: row.toAccount,
    introMessage: row.introMessage,
    status: row.status as FriendRequest["status"],
    conversationId: row.conversationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertAccount(value: string): void {
  if (!isAccountId(value)) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }
}

/** Trim, strip NUL bytes, map empty/whitespace to null, and cap at 500 characters. */
export function normalizeIntroMessage(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "introMessage must be a string");
  }
  const cleaned = value.split(String.fromCharCode(0)).join("").trim();
  if (cleaned.length === 0) return null;
  if ([...cleaned].length > FRIEND_REQUEST_INTRO_MAX) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      `introMessage must be at most ${FRIEND_REQUEST_INTRO_MAX} characters`,
    );
  }
  return cleaned;
}

/** Serialize all friend-request mutations for one unordered account pair. */
async function lockPair(tx: Tx, a: string, b: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${dmPairKey(a, b)}, 0))`);
}

async function findAccepted(tx: Tx, a: string, b: string): Promise<FriendRequestRow | undefined> {
  const rows = await tx
    .select()
    .from(friendRequests)
    .where(
      and(
        eq(friendRequests.status, "accepted"),
        or(
          and(eq(friendRequests.fromAccount, a), eq(friendRequests.toAccount, b)),
          and(eq(friendRequests.fromAccount, b), eq(friendRequests.toAccount, a)),
        ),
      ),
    )
    .limit(1);
  return rows[0];
}

async function findPending(
  tx: Tx,
  from: string,
  to: string,
): Promise<FriendRequestRow | undefined> {
  const rows = await tx
    .select()
    .from(friendRequests)
    .where(
      and(
        eq(friendRequests.status, "pending"),
        eq(friendRequests.fromAccount, from),
        eq(friendRequests.toAccount, to),
      ),
    )
    .limit(1);
  return rows[0];
}

async function ensureDmConversation(
  db: Database,
  runtime: ApiRuntime,
  a: string,
  b: string,
): Promise<string> {
  const dm = await createDm(db, runtime, a, b);
  return dm.conversationId;
}

async function acceptRow(
  tx: Tx,
  id: string,
  conversationId: string,
): Promise<FriendRequestRow | undefined> {
  const updated = await tx
    .update(friendRequests)
    .set({ status: "accepted", conversationId, updatedAt: new Date() })
    .where(and(eq(friendRequests.id, id), eq(friendRequests.status, "pending")))
    .returning();
  return updated[0];
}

export interface CreateFriendRequestResult {
  status: 200 | 201;
  request: FriendRequest;
  conversationId: string | null;
  /** Set when a brand-new pending request was created (recipient to notify). */
  created: boolean;
}

export async function createFriendRequest(
  db: Database,
  runtime: ApiRuntime,
  caller: string,
  toAccount: string,
  introMessage: unknown,
): Promise<CreateFriendRequestResult> {
  assertAccount(toAccount);
  if (toAccount === caller) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "cannot send a friend request to yourself");
  }
  const intro = normalizeIntroMessage(introMessage);

  return db.transaction(async (tx) => {
    await lockPair(tx, caller, toAccount);

    const accepted = await findAccepted(tx, caller, toAccount);
    if (accepted) {
      let conversationId = accepted.conversationId;
      let row = accepted;
      if (!conversationId) {
        conversationId = await ensureDmConversation(db, runtime, caller, toAccount);
        const patched = await tx
          .update(friendRequests)
          .set({ conversationId })
          .where(eq(friendRequests.id, accepted.id))
          .returning();
        row = patched[0] ?? accepted;
      }
      return { status: 200 as const, request: toDto(row), conversationId, created: false };
    }

    const reverse = await findPending(tx, toAccount, caller);
    if (reverse) {
      const conversationId = await ensureDmConversation(db, runtime, caller, toAccount);
      const row = await acceptRow(tx, reverse.id, conversationId);
      if (!row) {
        throw new HttpError(409, ErrorCode.CONFLICT, "friend request is already resolved");
      }
      return { status: 200 as const, request: toDto(row), conversationId, created: false };
    }

    const outgoing = await findPending(tx, caller, toAccount);
    if (outgoing) {
      return {
        status: 200 as const,
        request: toDto(outgoing),
        conversationId: null,
        created: false,
      };
    }

    const inserted = await tx
      .insert(friendRequests)
      .values({
        id: randomUUID(),
        fromAccount: caller,
        toAccount,
        introMessage: intro,
        status: "pending",
      })
      .returning();
    return {
      status: 201 as const,
      request: toDto(inserted[0]!),
      conversationId: null,
      created: true,
    };
  });
}

export async function listFriendRequests(
  db: Database,
  caller: string,
): Promise<FriendRequestsListResponse> {
  const [incoming, outgoing, friends] = await Promise.all([
    db
      .select()
      .from(friendRequests)
      .where(and(eq(friendRequests.toAccount, caller), eq(friendRequests.status, "pending")))
      .orderBy(desc(friendRequests.createdAt), desc(friendRequests.id)),
    db
      .select()
      .from(friendRequests)
      .where(and(eq(friendRequests.fromAccount, caller), eq(friendRequests.status, "pending")))
      .orderBy(desc(friendRequests.createdAt), desc(friendRequests.id)),
    db
      .select()
      .from(friendRequests)
      .where(
        and(
          eq(friendRequests.status, "accepted"),
          or(eq(friendRequests.fromAccount, caller), eq(friendRequests.toAccount, caller)),
        ),
      )
      .orderBy(desc(friendRequests.updatedAt), desc(friendRequests.id)),
  ]);
  return {
    incoming: incoming.map(toDto),
    outgoing: outgoing.map(toDto),
    friends: friends.map(toDto),
  };
}

async function loadRequest(tx: Tx, id: string): Promise<FriendRequestRow> {
  const rows = await tx.select().from(friendRequests).where(eq(friendRequests.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new HttpError(404, ErrorCode.NOT_FOUND, "friend request not found");
  return row;
}

export async function acceptFriendRequest(
  db: Database,
  runtime: ApiRuntime,
  caller: string,
  id: string,
): Promise<{ request: FriendRequest; conversationId: string }> {
  return db.transaction(async (tx) => {
    const initial = await loadRequest(tx, id);
    await lockPair(tx, initial.fromAccount, initial.toAccount);
    const row = await loadRequest(tx, id);
    if (row.toAccount !== caller) {
      throw new HttpError(
        403,
        ErrorCode.FORBIDDEN,
        "only the recipient may accept a friend request",
      );
    }
    if (row.status !== "pending") {
      throw new HttpError(409, ErrorCode.CONFLICT, "friend request is already resolved");
    }
    const conversationId = await ensureDmConversation(db, runtime, row.fromAccount, row.toAccount);
    const updated = await tx
      .update(friendRequests)
      .set({ status: "accepted", conversationId, updatedAt: new Date() })
      .where(
        and(
          eq(friendRequests.id, id),
          eq(friendRequests.toAccount, caller),
          eq(friendRequests.status, "pending"),
        ),
      )
      .returning();
    if (!updated[0]) {
      throw new HttpError(409, ErrorCode.CONFLICT, "friend request is already resolved");
    }
    return { request: toDto(updated[0]), conversationId };
  });
}

export async function declineFriendRequest(
  db: Database,
  caller: string,
  id: string,
): Promise<{ request: FriendRequest }> {
  return db.transaction(async (tx) => {
    const initial = await loadRequest(tx, id);
    await lockPair(tx, initial.fromAccount, initial.toAccount);
    const row = await loadRequest(tx, id);
    if (row.toAccount !== caller && row.fromAccount !== caller) {
      throw new HttpError(
        403,
        ErrorCode.FORBIDDEN,
        "only the recipient or sender may decline a friend request",
      );
    }
    if (row.status !== "pending") {
      throw new HttpError(409, ErrorCode.CONFLICT, "friend request is already resolved");
    }
    const updated = await tx
      .update(friendRequests)
      .set({ status: "declined", updatedAt: new Date() })
      .where(and(eq(friendRequests.id, id), eq(friendRequests.status, "pending")))
      .returning();
    if (!updated[0]) {
      throw new HttpError(409, ErrorCode.CONFLICT, "friend request is already resolved");
    }
    return { request: toDto(updated[0]) };
  });
}

export async function removeFriend(
  db: Database,
  caller: string,
  account: string,
): Promise<{ removed: true }> {
  assertAccount(account);
  if (account === caller) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "friendship not found");
  }
  return db.transaction(async (tx) => {
    await lockPair(tx, caller, account);
    const removed = await tx
      .update(friendRequests)
      .set({ status: "declined", updatedAt: new Date() })
      .where(
        and(
          eq(friendRequests.status, "accepted"),
          or(
            and(eq(friendRequests.fromAccount, caller), eq(friendRequests.toAccount, account)),
            and(eq(friendRequests.fromAccount, account), eq(friendRequests.toAccount, caller)),
          ),
        ),
      )
      .returning({ id: friendRequests.id });
    if (removed.length === 0) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "friendship not found");
    }
    return { removed: true as const };
  });
}
