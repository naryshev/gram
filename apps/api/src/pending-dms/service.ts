import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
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
  type PendingDmDismissResponse,
  type PendingDmFlushedResponse,
  type PendingDmIncoming,
  type PendingDmOutgoing,
  type PendingDmUpsertResponse,
  type PendingDmsListResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { devices, keyPackages, pendingDms } from "../db/schema.js";
import { HttpError, utcDayEnd } from "../errors.js";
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

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Serialize every quota decision that involves `sender` or `recipient`.
 * Locks are taken in sorted key order so concurrent upserts that share either
 * account cannot deadlock, and the count checks below see committed state.
 */
async function lockPendingDmAccounts(tx: Tx, sender: string, recipient: string): Promise<void> {
  const keys = [`pending-dm:acct:${sender}`, `pending-dm:acct:${recipient}`].sort();
  for (const key of keys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

/**
 * Atomically consume `count` of the sender's daily quota.
 * The conditional ON CONFLICT update only succeeds while used + n <= cap, so
 * concurrent requests cannot push the counter past the cap.
 */
async function consumeDailyQuota(
  tx: Tx,
  sender: string,
  day: string,
  count: number,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    INSERT INTO pending_dm_daily_usage (sender_account, day, count)
    VALUES (${sender}, ${day}, ${count})
    ON CONFLICT (sender_account, day) DO UPDATE
      SET count = pending_dm_daily_usage.count + EXCLUDED.count
      WHERE pending_dm_daily_usage.count + EXCLUDED.count <= ${PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY}
    RETURNING count
  `);
  return Array.isArray(rows) ? rows.length > 0 : false;
}

/**
 * Recipient-cap policy (anti lock-out).
 *
 * A pending row is "related" when the sender and recipient already share a DM
 * conversation or an accepted friendship. When a recipient already has
 * PENDING_DM_MAX_SENDERS_PER_RECIPIENT active senders and a new sender arrives:
 *   - evict the oldest active row whose sender is NOT related to the recipient,
 *     and admit the new sender;
 *   - if every active row is from a related sender, reject with 429.
 * Related senders are therefore never evicted, and strangers who filled the
 * inbox cannot keep a later sender out: the new sender simply replaces the
 * oldest stranger. Eviction removes server metadata only; the evicted sender's
 * client keeps its encrypted local queue and re-registers the row on its next
 * sync, and still delivers once the recipient's KeyPackage appears.
 */
async function evictOldestUnrelatedSender(
  tx: Tx,
  recipient: string,
  now: Date,
): Promise<boolean> {
  const rows = await tx.execute(sql`
    DELETE FROM pending_dms
    WHERE id = (
      SELECT p.id
      FROM pending_dms p
      WHERE p.recipient_account = ${recipient}
        AND p.flushed_at IS NULL
        AND p.expires_at > ${now.toISOString()}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM conversations c
          WHERE c.kind = 'dm'
            AND c.dm_pair_key = CASE
              WHEN p.sender_account < p.recipient_account
                THEN p.sender_account || ':' || p.recipient_account
              ELSE p.recipient_account || ':' || p.sender_account
            END
        )
        AND NOT EXISTS (
          SELECT 1 FROM friend_requests f
          WHERE f.status = 'accepted'
            AND (
              (f.from_account = p.sender_account AND f.to_account = p.recipient_account)
              OR (f.from_account = p.recipient_account AND f.to_account = p.sender_account)
            )
        )
      ORDER BY p.first_at ASC, p.id ASC
      LIMIT 1
      FOR UPDATE
    )
    RETURNING id
  `);
  return Array.isArray(rows) ? rows.length > 0 : false;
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
    await lockPendingDmAccounts(tx, sender, recipient);

    const existingRows = await tx
      .select()
      .from(pendingDms)
      .where(and(eq(pendingDms.senderAccount, sender), eq(pendingDms.recipientAccount, recipient)))
      .limit(1);
    const existing = existingRows[0];
    const isActive = Boolean(existing && existing.flushedAt === null && existing.expiresAt > now);

    if (!isActive) {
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
          now.getTime() + 60_000,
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
        const evicted = await evictOldestUnrelatedSender(tx, recipient, now);
        if (!evicted) {
          throw new HttpError(
            429,
            ErrorCode.RATE_LIMITED,
            "recipient pending DM inbox is full",
            now.getTime() + 60_000,
          );
        }
      }
    }

    // Quota is consumed only after the caps pass, and rolls back with the transaction.
    const consumed = await consumeDailyQuota(tx, sender, day, count);
    if (!consumed) {
      throw new HttpError(
        429,
        ErrorCode.RATE_LIMITED,
        "daily pending DM message limit exceeded",
        utcDayEnd(day),
      );
    }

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
          // New activity from the sender resurfaces a row the recipient dismissed.
          dismissedAt: null,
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
          dismissedAt: null,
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
            dismissedAt: null,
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

    return row;
  });

  const ready = await computeReadyRecipients(db, [saved.recipientAccount]);
  return {
    pending: toOutgoing(saved, ready.has(saved.recipientAccount)),
  };
}

/**
 * List pending DMs for `caller`.
 * - `outgoing`: the caller's own outgoing rows (rows where caller is the sender),
 *   with computed `recipientReady`.
 * - `incoming`: metadata {sender, count, firstAt} strictly scoped to `caller` as
 *   recipient, excluding rows the recipient dismissed.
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
          isNull(pendingDms.dismissedAt),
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
 * Recipient-scoped dismiss: hides the waiting row from `sender` for `caller` only.
 * Idempotent for an already dismissed row. Returns the same 404 whether there is
 * no active row from that sender to the caller, the row expired, or it was flushed,
 * so a caller cannot probe other recipients' pending rows.
 */
export async function dismissIncomingPendingDm(
  db: Database,
  caller: string,
  sender: string,
  now = new Date(),
): Promise<PendingDmDismissResponse> {
  if (!isAccountId(sender)) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "pending DM not found");
  }
  const updated = await db
    .update(pendingDms)
    .set({ dismissedAt: sql`coalesce(${pendingDms.dismissedAt}, ${now.toISOString()}::timestamptz)` })
    .where(
      and(
        eq(pendingDms.recipientAccount, caller),
        eq(pendingDms.senderAccount, sender),
        isNull(pendingDms.flushedAt),
        gt(pendingDms.expiresAt, now),
      ),
    )
    .returning({ id: pendingDms.id });

  if (!updated[0]) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "pending DM not found");
  }
  return { dismissed: true, sender };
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
  await db.execute(sql`DELETE FROM pending_dm_daily_usage WHERE day < ${cutoffDay}`);
  return Array.isArray(deleted) ? deleted.length : 0;
}
