import { sql } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { notifyRateLimits } from "../db/schema.js";
import { HttpError } from "../errors.js";

/**
 * Persistent Postgres-backed quota / rate-limit check.
 * Zero in-memory state: survives restarts and cannot be evicted by unrelated keys.
 */
export async function hitNotifyQuota(
  db: Database,
  bucketKey: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now(),
): Promise<void> {
  const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const expiresAtMs = windowStartMs + windowMs;
  const windowStart = new Date(windowStartMs);
  const expiresAt = new Date(expiresAtMs);

  const rows = await db
    .insert(notifyRateLimits)
    .values({ bucketKey, windowStart, count: 1, expiresAt })
    .onConflictDoUpdate({
      target: [notifyRateLimits.bucketKey, notifyRateLimits.windowStart],
      set: { count: sql`${notifyRateLimits.count} + 1` },
    })
    .returning({ count: notifyRateLimits.count });

  const count = rows[0]?.count ?? 0;
  if (count > limit) {
    throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded", expiresAtMs);
  }
}

export async function hitNotifyDailyQuota(
  db: Database,
  bucketKey: string,
  limit: number,
  nowMs = Date.now(),
): Promise<void> {
  const now = new Date(nowMs);
  const dayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const nextDayMs = dayStartMs + 24 * 60 * 60 * 1000;
  const windowStart = new Date(dayStartMs);
  const expiresAt = new Date(nextDayMs);

  const rows = await db
    .insert(notifyRateLimits)
    .values({ bucketKey, windowStart, count: 1, expiresAt })
    .onConflictDoUpdate({
      target: [notifyRateLimits.bucketKey, notifyRateLimits.windowStart],
      set: { count: sql`${notifyRateLimits.count} + 1` },
    })
    .returning({ count: notifyRateLimits.count });

  const count = rows[0]?.count ?? 0;
  if (count > limit) {
    throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded", nextDayMs);
  }
}
