import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  ErrorCode,
  NOTIFY_CT_BUCKETS,
  NOTIFY_MAX_CT_BYTES,
  type DeliveredNotification,
  type NotifySendRequest,
  type NotifySendResponse,
  type NotifySubscription,
  type SealedEnvelope,
  type SubscriptionState,
} from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import type { ApiConfig } from "../config.js";
import type { Database } from "../db/client.js";
import {
  devices,
  notifyDapps,
  notifyDeliveries,
  notifyDeviceKeys,
  notifyIdempotency,
  notifyMessages,
  notifySeenIds,
  notifySubscriptions,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import type { AuthenticatedDapp } from "./auth-service.js";
import {
  NOTIFY_IDEMPOTENCY_TTL_MS,
  NOTIFY_RETENTION_MS,
  NOTIFY_TIMESTAMP_WINDOW_MS,
  formatUtcSecond,
} from "./crypto.js";
import { hitNotifyDailyQuota, hitNotifyQuota } from "./quotas.js";
import { notFoundError, rowToDapp } from "./registry-service.js";

const VALID_CT_BUCKETS = new Set<number>(NOTIFY_CT_BUCKETS);
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function unsubscribedError(): HttpError {
  return new HttpError(
    403,
    ErrorCode.NOTIFY_UNSUBSCRIBED,
    "recipient is not accepting notifications from this dApp",
  );
}

function requestHash(input: NotifySendRequest): string {
  return createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

function validateSealedEnvelopes(sealed: SealedEnvelope[]): void {
  const seenDevices = new Set<string>();
  for (const env of sealed) {
    if (seenDevices.has(env.deviceId)) {
      throw new HttpError(
        409,
        ErrorCode.NOTIFY_DEVICES_CHANGED,
        "sealed envelopes contain duplicate deviceId",
      );
    }
    seenDevices.add(env.deviceId);
    const ctBytes = decodeBase64Url(env.ct);
    if (!ctBytes) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid ciphertext encoding");
    }
    if (ctBytes.length > NOTIFY_MAX_CT_BYTES) {
      throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "ciphertext exceeds size cap");
    }
    if (!VALID_CT_BUCKETS.has(ctBytes.length)) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "ciphertext length is not a valid bucket");
    }
  }
}

export async function sendNotification(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  dapp: AuthenticatedDapp,
  input: NotifySendRequest,
  now = new Date(),
): Promise<{ status: 200 | 201; body: NotifySendResponse }> {
  validateSealedEnvelopes(input.sealed);

  const hash = requestHash(input);

  // Check idempotency BEFORE timestamp or consent checks (contract §5)
  const existingIdemp = await db
    .select()
    .from(notifyIdempotency)
    .where(
      and(
        eq(notifyIdempotency.dappId, dapp.dappId),
        eq(notifyIdempotency.idempotencyKey, input.idempotencyKey),
      ),
    )
    .limit(1);
  if (existingIdemp[0] && existingIdemp[0].expiresAt > now) {
    if (existingIdemp[0].requestHash !== hash) {
      throw new HttpError(
        409,
        ErrorCode.NOTIFY_IDEMPOTENCY_CONFLICT,
        "idempotencyKey reused with different request body",
      );
    }
    return { status: 200, body: existingIdemp[0].response as NotifySendResponse };
  }

  // Validate ±300 s timestamp window for new sends (B14)
  const senderTsMs = Date.parse(input.timestamp);
  if (!Number.isFinite(senderTsMs) || Math.abs(now.getTime() - senderTsMs) > NOTIFY_TIMESTAMP_WINDOW_MS) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "timestamp outside allowed ±300s window");
  }

  // Persistent Postgres quotas in exact contract order (B19)
  const nowMs = now.getTime();
  await hitNotifyQuota(db, `notify:send-dapp-min:${dapp.dappId}`, 60, MIN_MS, nowMs);
  await hitNotifyDailyQuota(db, `notify:send-dapp-day:${dapp.dappId}`, 1000, nowMs);
  await hitNotifyQuota(db, "notify:send-global-min", 1000, MIN_MS, nowMs);
  await hitNotifyQuota(db, `notify:send-pair-hr:${dapp.dappId}:${input.to}`, 10, HOUR_MS, nowMs);
  await hitNotifyQuota(db, `notify:send-recip-hr:${input.to}`, 30, HOUR_MS, nowMs);

  const expiresAtDate = new Date(nowMs + NOTIFY_RETENTION_MS);
  const idempExpiresAt = new Date(nowMs + NOTIFY_IDEMPOTENCY_TTL_MS);
  const responseBody: NotifySendResponse = {
    notificationId: input.notificationId,
    acceptedAt: formatUtcSecond(now),
    expiresAt: formatUtcSecond(expiresAtDate),
  };

  let deliveredBox: "inbox" | "requests" = "inbox";
  let silent = false;

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`gram:notify:${input.to}:${dapp.ownerAccount}`}))`,
    );

    // Recheck dApp approval inside transaction (B11)
    const dappLive = await txDb
      .select({ status: notifyDapps.status })
      .from(notifyDapps)
      .where(eq(notifyDapps.dappId, dapp.dappId))
      .limit(1);
    if (dappLive[0]?.status !== "approved") {
      throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
    }

    // Check cross-dappId owner-account tombstone and current subscription state (B11, B12)
    const subRows = await txDb
      .select({ dappId: notifySubscriptions.dappId, state: notifySubscriptions.state })
      .from(notifySubscriptions)
      .where(
        and(
          eq(notifySubscriptions.recipientAccount, input.to),
          eq(notifySubscriptions.dappOwnerAccount, dapp.ownerAccount),
        ),
      );
    const exactSub = subRows.find((r) => r.dappId === dapp.dappId);
    const ownerTombstone = !exactSub && subRows.some((r) => r.state === "unsubscribed");

    if (ownerTombstone || exactSub?.state === "unsubscribed") {
      throw unsubscribedError();
    }

    // Fetch active devices with notify keys; unknown/no-devices gives identical 403 as unsubscribed
    const activeNotifyDevices = await txDb
      .select({ deviceId: notifyDeviceKeys.deviceId })
      .from(notifyDeviceKeys)
      .innerJoin(
        devices,
        and(
          eq(devices.account, notifyDeviceKeys.account),
          eq(devices.deviceId, notifyDeviceKeys.deviceId),
          eq(devices.status, "active"),
        ),
      )
      .where(eq(notifyDeviceKeys.account, input.to));

    if (activeNotifyDevices.length === 0) {
      throw unsubscribedError();
    }

    // Exact device set check (B15)
    const activeSet = new Set(activeNotifyDevices.map((d) => d.deviceId));
    if (
      activeSet.size !== input.sealed.length ||
      input.sealed.some((env) => !activeSet.has(env.deviceId))
    ) {
      throw new HttpError(
        409,
        ErrorCode.NOTIFY_DEVICES_CHANGED,
        "sealed envelopes do not match active recipient devices",
      );
    }

    const currentState: SubscriptionState = (exactSub?.state as SubscriptionState | undefined) ?? "none";
    if (currentState === "request") {
      throw new HttpError(
        403,
        ErrorCode.NOTIFY_CONSENT_PENDING,
        "first contact is still awaiting recipient consent",
      );
    }

    if (currentState === "none") {
      // First contact: persistent Postgres 5/day per recipient across all dApps (B19)
      await hitNotifyDailyQuota(txDb, `notify:first-contact-day:${input.to}`, 5, nowMs);
      await txDb.insert(notifySubscriptions).values({
        recipientAccount: input.to,
        dappId: dapp.dappId,
        dappOwnerAccount: dapp.ownerAccount,
        state: "request",
        updatedAt: now,
      });
      deliveredBox = "requests";
      silent = false;
    } else if (currentState === "muted") {
      deliveredBox = "inbox";
      silent = true;
    } else {
      deliveredBox = "inbox";
      silent = false;
    }

    // B14: 30-day unique (dappId, notificationId) retained even if user deletes the notification
    try {
      await txDb.insert(notifySeenIds).values({
        dappId: dapp.dappId,
        notificationId: input.notificationId,
        expiresAt: expiresAtDate,
      });
    } catch (err) {
      const code =
        (err as { code?: string; cause?: { code?: string } }).code ??
        (err as { cause?: { code?: string } }).cause?.code;
      if (code === "23505") {
        throw new HttpError(409, ErrorCode.CONFLICT, "notificationId already used");
      }
      throw err;
    }

    await txDb.insert(notifyMessages).values({
      dappId: dapp.dappId,
      notificationId: input.notificationId,
      recipientAccount: input.to,
      box: deliveredBox,
      silent,
      senderTimestamp: new Date(senderTsMs),
      acceptedAt: now,
      expiresAt: expiresAtDate,
    });

    // Single atomic batch insert for all device copies (hot path)
    await txDb.insert(notifyDeliveries).values(
      input.sealed.map((env) => ({
        dappId: dapp.dappId,
        notificationId: input.notificationId,
        recipientAccount: input.to,
        deviceId: env.deviceId,
        envelope: env,
        ackedAt: null,
        acceptedAt: now,
        expiresAt: expiresAtDate,
      })),
    );

    // B21: Per-recipient stored notification cap with oldest eviction
    const maxStored = config.notifyMaxStoredPerRecipient;
    const countRows = await txDb
      .select({ count: sql<number>`count(*)::int` })
      .from(notifyMessages)
      .where(eq(notifyMessages.recipientAccount, input.to));
    const storedCount = countRows[0]?.count ?? 0;
    if (storedCount > maxStored) {
      const excess = storedCount - maxStored;
      await tx.execute(sql`
        DELETE FROM notify_messages
        WHERE (dapp_id, notification_id) IN (
          SELECT dapp_id, notification_id
          FROM notify_messages
          WHERE recipient_account = ${input.to}
          ORDER BY accepted_at ASC, notification_id ASC
          LIMIT ${excess}
        )
      `);
    }

    await txDb
      .insert(notifyIdempotency)
      .values({
        dappId: dapp.dappId,
        idempotencyKey: input.idempotencyKey,
        requestHash: hash,
        response: responseBody,
        expiresAt: idempExpiresAt,
      })
      .onConflictDoUpdate({
        target: [notifyIdempotency.dappId, notifyIdempotency.idempotencyKey],
        set: {
          requestHash: hash,
          response: responseBody,
          expiresAt: idempExpiresAt,
        },
      });
  });

  if (!silent) {
    runtime.hub.publishAccountEvent(input.to, {
      type: "notify",
      box: deliveredBox,
      dappId: dapp.dappId,
      notificationId: input.notificationId,
    });
  }

  return { status: 201, body: responseBody };
}

export async function listSubscriptions(
  db: Database,
  recipientAccount: string,
  query: { cursor?: string; limit: number },
): Promise<{ subscriptions: NotifySubscription[]; nextCursor: string | null }> {
  let cursorDate: Date | null = null;
  if (query.cursor) {
    const raw = decodeBase64Url(query.cursor);
    if (!raw) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    const parsed = Date.parse(Buffer.from(raw).toString("utf8"));
    if (!Number.isFinite(parsed)) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    cursorDate = new Date(parsed);
  }

  const conds = [eq(notifySubscriptions.recipientAccount, recipientAccount)];
  if (cursorDate) conds.push(lt(notifySubscriptions.updatedAt, cursorDate));

  const rows = await db
    .select({
      sub: notifySubscriptions,
      dapp: notifyDapps,
    })
    .from(notifySubscriptions)
    .innerJoin(notifyDapps, eq(notifySubscriptions.dappId, notifyDapps.dappId))
    .where(and(...conds))
    .orderBy(desc(notifySubscriptions.updatedAt))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeBase64Url(Buffer.from(page[page.length - 1]!.sub.updatedAt.toISOString(), "utf8"))
      : null;

  return {
    subscriptions: page.map((r) => ({
      dappId: r.sub.dappId,
      state: r.sub.state as SubscriptionState,
      updatedAt: formatUtcSecond(r.sub.updatedAt),
      dapp: r.dapp.status === "approved" ? rowToDapp(r.dapp) : null,
    })),
    nextCursor,
  };
}

export async function getSubscription(
  db: Database,
  recipientAccount: string,
  dappId: string,
): Promise<NotifySubscription> {
  const dappRows = await db
    .select()
    .from(notifyDapps)
    .where(eq(notifyDapps.dappId, dappId))
    .limit(1);
  const dapp = dappRows[0];

  const subRows = await db
    .select()
    .from(notifySubscriptions)
    .where(
      and(
        eq(notifySubscriptions.recipientAccount, recipientAccount),
        eq(notifySubscriptions.dappId, dappId),
      ),
    )
    .limit(1);
  const sub = subRows[0];

  if (!sub) {
    if (!dapp || dapp.status !== "approved") throw notFoundError();
    return {
      dappId,
      state: "none",
      updatedAt: null,
      dapp: rowToDapp(dapp),
    };
  }

  return {
    dappId,
    state: sub.state as SubscriptionState,
    updatedAt: formatUtcSecond(sub.updatedAt),
    dapp: dapp && dapp.status === "approved" ? rowToDapp(dapp) : null,
  };
}

export async function setSubscriptionState(
  db: Database,
  recipientAccount: string,
  dappId: string,
  targetState: "allowed" | "muted",
  now = new Date(),
): Promise<NotifySubscription> {
  const dappRows = await db
    .select()
    .from(notifyDapps)
    .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.status, "approved")))
    .limit(1);
  const dapp = dappRows[0];
  if (!dapp) throw notFoundError();

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await txDb
      .insert(notifySubscriptions)
      .values({
        recipientAccount,
        dappId,
        dappOwnerAccount: dapp.account,
        state: targetState,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [notifySubscriptions.recipientAccount, notifySubscriptions.dappId],
        set: { state: targetState, updatedAt: now },
      });

    // Move any stored requests from this dApp into Inbox (silent if muted)
    await txDb
      .update(notifyMessages)
      .set({ box: "inbox", silent: targetState === "muted" })
      .where(
        and(
          eq(notifyMessages.recipientAccount, recipientAccount),
          eq(notifyMessages.dappId, dappId),
          eq(notifyMessages.box, "requests"),
        ),
      );
  });

  return {
    dappId,
    state: targetState,
    updatedAt: formatUtcSecond(now),
    dapp: rowToDapp(dapp),
  };
}

export async function unsubscribeDapp(
  db: Database,
  recipientAccount: string,
  dappId: string,
  now = new Date(),
): Promise<NotifySubscription> {
  const dappRows = await db
    .select()
    .from(notifyDapps)
    .where(eq(notifyDapps.dappId, dappId))
    .limit(1);
  const dapp = dappRows[0];
  if (!dapp) throw notFoundError();

  const existingSub = await db
    .select({ dappId: notifySubscriptions.dappId })
    .from(notifySubscriptions)
    .where(
      and(
        eq(notifySubscriptions.recipientAccount, recipientAccount),
        eq(notifySubscriptions.dappId, dappId),
      ),
    )
    .limit(1);

  if (dapp.status !== "approved" && existingSub.length === 0) {
    throw notFoundError();
  }

  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await txDb
      .insert(notifySubscriptions)
      .values({
        recipientAccount,
        dappId,
        dappOwnerAccount: dapp.account,
        state: "unsubscribed",
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [notifySubscriptions.recipientAccount, notifySubscriptions.dappId],
        set: { state: "unsubscribed", updatedAt: now },
      });

    // Delete stored notifications from this dApp for this user (notify_seen_ids keeps 30d uniqueness)
    await txDb
      .delete(notifyMessages)
      .where(
        and(
          eq(notifyMessages.recipientAccount, recipientAccount),
          eq(notifyMessages.dappId, dappId),
        ),
      );
  });

  return {
    dappId,
    state: "unsubscribed",
    updatedAt: formatUtcSecond(now),
    dapp: dapp.status === "approved" ? rowToDapp(dapp) : null,
  };
}

function rowToDelivered(
  msg: typeof notifyMessages.$inferSelect,
  del: typeof notifyDeliveries.$inferSelect,
): DeliveredNotification {
  return {
    type: "dapp_notification",
    box: msg.box as "inbox" | "requests",
    dappId: msg.dappId,
    to: msg.recipientAccount,
    deviceId: del.deviceId,
    notificationId: msg.notificationId,
    timestamp: formatUtcSecond(msg.senderTimestamp),
    acceptedAt: formatUtcSecond(msg.acceptedAt),
    expiresAt: formatUtcSecond(msg.expiresAt),
    silent: msg.silent,
    acked: del.ackedAt !== null,
    sealed: del.envelope as SealedEnvelope,
  };
}

export async function listInbox(
  db: Database,
  caller: { account: string; deviceId: string },
  query: { box: "inbox" | "requests"; unacked?: "true" | "false"; cursor?: string; limit: number },
): Promise<{ notifications: DeliveredNotification[]; nextCursor: string | null }> {
  let cursorDate: Date | null = null;
  if (query.cursor) {
    const raw = decodeBase64Url(query.cursor);
    if (!raw) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    const parsed = Date.parse(Buffer.from(raw).toString("utf8"));
    if (!Number.isFinite(parsed)) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    cursorDate = new Date(parsed);
  }

  const conds = [
    eq(notifyDeliveries.recipientAccount, caller.account),
    eq(notifyDeliveries.deviceId, caller.deviceId),
    eq(notifyMessages.box, query.box),
  ];
  if (query.unacked === "true") {
    conds.push(isNull(notifyDeliveries.ackedAt));
  } else if (query.unacked === "false") {
    conds.push(sql`${notifyDeliveries.ackedAt} IS NOT NULL`);
  }
  if (cursorDate) {
    conds.push(lt(notifyDeliveries.acceptedAt, cursorDate));
  }

  const rows = await db
    .select({ msg: notifyMessages, del: notifyDeliveries })
    .from(notifyDeliveries)
    .innerJoin(
      notifyMessages,
      and(
        eq(notifyDeliveries.dappId, notifyMessages.dappId),
        eq(notifyDeliveries.notificationId, notifyMessages.notificationId),
      ),
    )
    .where(and(...conds))
    .orderBy(desc(notifyDeliveries.acceptedAt))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeBase64Url(Buffer.from(page[page.length - 1]!.del.acceptedAt.toISOString(), "utf8"))
      : null;

  return {
    notifications: page.map((r) => rowToDelivered(r.msg, r.del)),
    nextCursor,
  };
}

export async function getInboxItem(
  db: Database,
  caller: { account: string; deviceId: string },
  dappId: string,
  notificationId: string,
): Promise<DeliveredNotification> {
  const rows = await db
    .select({ msg: notifyMessages, del: notifyDeliveries })
    .from(notifyDeliveries)
    .innerJoin(
      notifyMessages,
      and(
        eq(notifyDeliveries.dappId, notifyMessages.dappId),
        eq(notifyDeliveries.notificationId, notifyMessages.notificationId),
      ),
    )
    .where(
      and(
        eq(notifyDeliveries.recipientAccount, caller.account),
        eq(notifyDeliveries.deviceId, caller.deviceId),
        eq(notifyDeliveries.dappId, dappId),
        eq(notifyDeliveries.notificationId, notificationId),
      ),
    )
    .limit(1);
  if (!rows[0]) throw notFoundError();
  return rowToDelivered(rows[0].msg, rows[0].del);
}

export async function ackNotifications(
  db: Database,
  caller: { account: string; deviceId: string },
  items: { dappId: string; notificationId: string }[],
  now = new Date(),
): Promise<{ acked: number }> {
  let acked = 0;
  for (const item of items) {
    const updated = await db
      .update(notifyDeliveries)
      .set({ ackedAt: now })
      .where(
        and(
          eq(notifyDeliveries.recipientAccount, caller.account),
          eq(notifyDeliveries.deviceId, caller.deviceId),
          eq(notifyDeliveries.dappId, item.dappId),
          eq(notifyDeliveries.notificationId, item.notificationId),
          isNull(notifyDeliveries.ackedAt),
        ),
      )
      .returning({ id: notifyDeliveries.notificationId });
    acked += updated.length;
  }
  return { acked };
}

export async function deleteNotification(
  db: Database,
  caller: { account: string },
  dappId: string,
  notificationId: string,
): Promise<void> {
  const deleted = await db
    .delete(notifyMessages)
    .where(
      and(
        eq(notifyMessages.recipientAccount, caller.account),
        eq(notifyMessages.dappId, dappId),
        eq(notifyMessages.notificationId, notificationId),
      ),
    )
    .returning({ id: notifyMessages.notificationId });
  if (deleted.length === 0) throw notFoundError();
}
