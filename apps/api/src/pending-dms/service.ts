import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  ErrorCode,
  PENDING_DM_COUNT_MAX,
  PENDING_DM_COUNT_MIN,
  PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY,
  PENDING_DM_MAX_RECIPIENTS_PER_SENDER,
  PENDING_DM_MAX_SENDERS_PER_RECIPIENT,
  PENDING_DM_TOTAL_COUNT_CAP,
  PENDING_DM_TTL_DAYS,
  isAccountId,
  type PendingDmFlushedResponse,
  type PendingDmIncoming,
  type PendingDmOutgoing,
  type PendingDmUpsertResponse,
  type PendingDmsListResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { devices, keyPackages, pendingDmDailyUsage, pendingDms } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_MS = PENDING_DM_TTL_DAYS * DAY_MS;
const DEFAULT_SWEEP_BATCH_SIZE = 500;

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function clampPendingDmCount(raw: number): number {
  const n = Number.isFinite(raw) ? Math.trunc(raw) : PENDING_DM_COUNT_MIN;
  return Math.min(PENDING_DM_COUNT_MAX, Math.max(PENDING_DM_COUNT_MIN, n));
}

async function computeReadyRecipients(
  db: Database,
  recipients: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(recipients)];
  if (unique.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ account: devices.account })
    .from(devices)
    .innerJoin(
      keyPackages,
      and(eq(keyPackages.account, devices.account), eq(keyPackages.deviceId, devices.deviceId)),
    )
    .where(
      and(
        inArray(devices.account, unique),
        eq(devices.status, "active"),
        or(isNull(keyPackages.claimedAt), eq(keyPackages.lastResort, true)),
      ),
    );
  return new Set(rows.map((r) => r.account));
}

function toOutgoing(
  row: {
    id: string;
    recipientAccount: string;
    messageCount: number;
    firstAt: Date;
    lastAt: Date;
    expiresAt: Date;
  },
  recipientReady: boolean,
): PendingDmOutgoing {
  return {
    id: row.id,
    recipient: row.recipientAccount,
    count: Math.min(PENDING_DM_TOTAL_COUNT_CAP, Math.max(1, row.messageCount)),
    firstAt: row.firstAt.toISOString(),
    lastAt: row.lastAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    recipientReady,
  };
}

/**
 * Record or increment a metadata-only pending DM row for (sender, recipient).
 * Stores zero message content, zero IPs, and zero user agents.
 * Note: user blocking does not exist in apps/api yet; if added later, exclude blocked senders here.
 */
export async function upsertPendingDm(
  db: Database,
  sender: string,
  recipient: string,
  rawCount: number,
  now = new Date(),
): Promise<PendingDmUpsertResponse> {
  if (!isAccountId(sender) || !isAccountId(recipient)) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be a native 0.0.<num> ID");
  }
  if (sender === recipient) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "cannot create a pending DM to yourself");
  }
  const count = clampPendingDmCount(rawCount);
  const expiresAt = new Date(now.getTime() + TTL_MS);
  const day = utcDay(now);

  const saved = await db.transaction(async (tx) => {
    const usageRows = await tx
      .select({ count: pendingDmDailyUsage.count })
      .from(pendingDmDailyUsage)
      .where(and(eq(pendingDmDailyUsage.senderAccount, sender), eq(pendingDmDailyUsage.day, day)))
      .limit(1);
    const usedToday = usageRows[0]?.count ?? 0;
    if (usedToday + count > PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY) {
      throw new HttpError(
        429,
        ErrorCode.RATE_LIMITED,
        "daily pending DM message limit exceeded",
      );
    }

    const existingRows = await tx
      .select()
      .from(pendingDms)
      .where(and(eq(pendingDms.senderAccount, sender), eq(pendingDms.recipientAccount, recipient)))
      .limit(1);
    const existing = existingRows[0];
    const isActive = Boolean(existing && existing.flushedAt === null && existing.expiresAt > now);

    let row: {
      id: string;
      recipientAccount: string;
      messageCount: number;
      firstAt: Date;
      lastAt: Date;
      expiresAt: Date;
    };

    if (existing && isActive) {
      const nextCount = Math.min(PENDING_DM_TOTAL_COUNT_CAP, existing.messageCount + count);
      const updated = await tx
        .update(pendingDms)
        .set({
          messageCount: nextCount,
          lastAt: now,
          expiresAt,
        })
        .where(eq(pendingDms.id, existing.id))
        .returning({
          id: pendingDms.id,
          recipientAccount: pendingDms.recipientAccount,
          messageCount: pendingDms.messageCount,
          firstAt: pendingDms.firstAt,
          lastAt: pendingDms.lastAt,
          expiresAt: pendingDms.expiresAt,
        });
      row = updated[0]!;
    } else {
      const senderOpenRows = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(pendingDms)
        .where(
          and(
            eq(pendingDms.senderAccount, sender),
            isNull(pendingDms.flushedAt),
            gt(pendingDms.expiresAt, now),
          ),
        );
      if ((senderOpenRows[0]?.total ?? 0) >= PENDING_DM_MAX_RECIPIENTS_PER_SENDER) {
        throw new HttpError(
          429,
          ErrorCode.RATE_LIMITED,
          "too many open pending DM recipients",
        );
      }

      const recipientOpenRows = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(pendingDms)
        .where(
          and(
            eq(pendingDms.recipientAccount, recipient),
            isNull(pendingDms.flushedAt),
            gt(pendingDms.expiresAt, now),
          ),
        );
      if ((recipientOpenRows[0]?.total ?? 0) >= PENDING_DM_MAX_SENDERS_PER_RECIPIENT) {
        throw new HttpError(
          429,
          ErrorCode.RATE_LIMITED,
          "recipient pending DM inbox is full",
        );
      }

      const cappedCount = Math.min(PENDING_DM_TOTAL_COUNT_CAP, count);
      const freshId = randomNonce();
      const inserted = await tx
        .insert(pendingDms)
        .values({
          id: freshId,
          senderAccount: sender,
          recipientAccount: recipient,
          messageCount: cappedCount,
          firstAt: now,
          lastAt: now,
          expiresAt,
          flushedAt: null,
        })
        .onConflictDoUpdate({
          target: [pendingDms.senderAccount, pendingDms.recipientAccount],
          set: {
            id: freshId,
            messageCount: cappedCount,
            firstAt: now,
            lastAt: now,
            expiresAt,
            flushedAt: null,
          },
        })
        .returning({
          id: pendingDms.id,
          recipientAccount: pendingDms.recipientAccount,
          messageCount: pendingDms.messageCount,
          firstAt: pendingDms.firstAt,
          lastAt: pendingDms.lastAt,
          expiresAt: pendingDms.expiresAt,
        });
      row = inserted[0]!;
    }

    await tx
      .insert(pendingDmDailyUsage)
      .values({ senderAccount: sender, day, count })
      .onConflictDoUpdate({
        target: [pendingDmDailyUsage.senderAccount, pendingDmDailyUsage.day],
        set: { count: sql`${pendingDmDailyUsage.count} + ${count}` },
      });

    return row;
  });

  const ready = await computeReadyRecipients(db, [saved.recipientAccount]);
  return {
    pending: toOutgoing(saved, ready.has(saved.recipientAccount)),
  };
}

/**
 * List outgoing pending DMs for `caller` (with computed `recipientReady`) and
 * incoming pending DM metadata strictly scoped to `caller` as recipient.
 */
export async function listPendingDms(
  db: Database,
  caller: string,
  now = new Date(),
): Promise<PendingDmsListResponse> {
  const [outgoingRows, incomingRows] = await Promise.all([
    db
      .select({
        id: pendingDms.id,
        recipientAccount: pendingDms.recipientAccount,
        messageCount: pendingDms.messageCount,
        firstAt: pendingDms.firstAt,
        lastAt: pendingDms.lastAt,
        expiresAt: pendingDms.expiresAt,
      })
      .from(pendingDms)
      .where(
        and(
          eq(pendingDms.senderAccount, caller),
          isNull(pendingDms.flushedAt),
          gt(pendingDms.expiresAt, now),
        ),
      )
      .orderBy(desc(pendingDms.lastAt)),
    db
      .select({
        senderAccount: pendingDms.senderAccount,
        messageCount: pendingDms.messageCount,
        firstAt: pendingDms.firstAt,
      })
      .from(pendingDms)
      .where(
        and(
          eq(pendingDms.recipientAccount, caller),
          isNull(pendingDms.flushedAt),
          gt(pendingDms.expiresAt, now),
        ),
      )
      .orderBy(asc(pendingDms.firstAt)),
  ]);

  const ready = await computeReadyRecipients(
    db,
    outgoingRows.map((row) => row.recipientAccount),
  );

  const outgoing: PendingDmOutgoing[] = outgoingRows.map((row) =>
    toOutgoing(row, ready.has(row.recipientAccount)),
  );
  const incoming: PendingDmIncoming[] = incomingRows.map((row) => ({
    sender: row.senderAccount,
    count: Math.min(PENDING_DM_TOTAL_COUNT_CAP, Math.max(1, row.messageCount)),
    firstAt: row.firstAt.toISOString(),
  }));

  return { outgoing, incoming };
}

/**
 * Mark a pending DM row as flushed. Sender-only: returns the exact same 404
 * whether the id is unknown, belongs to another sender, is expired, or was already flushed.
 */
export async function markPendingDmFlushed(
  db: Database,
  caller: string,
  id: string,
  now = new Date(),
): Promise<PendingDmFlushedResponse> {
  const updated = await db
    .update(pendingDms)
    .set({ flushedAt: now })
    .where(
      and(
        eq(pendingDms.id, id),
        eq(pendingDms.senderAccount, caller),
        isNull(pendingDms.flushedAt),
        gt(pendingDms.expiresAt, now),
      ),
    )
    .returning({ id: pendingDms.id });

  if (!updated[0]) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "pending DM not found");
  }
  return { flushed: true, id: updated[0].id };
}

/**
 * Bounded batched DELETE of expired pending_dms rows using the expires_at index,
 * plus pruning of old daily usage counters.
 */
export async function sweepExpiredPendingDms(
  db: Database,
  now = new Date(),
  batchSize = DEFAULT_SWEEP_BATCH_SIZE,
): Promise<number> {
  const limit = Math.max(1, Math.min(5000, Math.trunc(batchSize)));
  const deleted = await db.execute(sql`
    DELETE FROM pending_dms
    WHERE id IN (
      SELECT id FROM pending_dms
      WHERE expires_at <= ${now.toISOString()}::timestamptz
      ORDER BY expires_at ASC
      LIMIT ${limit}
    )
    RETURNING id
  `);
  const cutoffDay = utcDay(new Date(now.getTime() - 2 * DAY_MS));
  await db.delete(pendingDmDailyUsage).where(lt(pendingDmDailyUsage.day, cutoffDay));
  return Array.isArray(deleted) ? deleted.length : 0;
}
