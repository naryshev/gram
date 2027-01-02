import { sql } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { appRateLimits } from "../db/schema.js";
import { HttpError } from "../errors.js";

export async function hitAppQuota(
  db: Database,
  bucketKey: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now(),
): Promise<void> {
  const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
  const expiresAtMs = windowStartMs + windowMs;
  const rows = await db
    .insert(appRateLimits)
    .values({
      bucketKey,
      windowStart: new Date(windowStartMs),
      count: 1,
      expiresAt: new Date(expiresAtMs),
    })
    .onConflictDoUpdate({
      target: [appRateLimits.bucketKey, appRateLimits.windowStart],
      set: { count: sql`${appRateLimits.count} + 1` },
    })
    .returning({ count: appRateLimits.count });
  if ((rows[0]?.count ?? 0) > limit) {
    throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded", expiresAtMs);
  }
}

export async function hitAppDailyQuota(
  db: Database,
  bucketKey: string,
  limit: number,
  nowMs = Date.now(),
): Promise<void> {
  const now = new Date(nowMs);
  const dayStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const nextDayMs = dayStartMs + 24 * 60 * 60 * 1000;
  const rows = await db
    .insert(appRateLimits)
    .values({
      bucketKey,
      windowStart: new Date(dayStartMs),
      count: 1,
      expiresAt: new Date(nextDayMs),
    })
    .onConflictDoUpdate({
      target: [appRateLimits.bucketKey, appRateLimits.windowStart],
      set: { count: sql`${appRateLimits.count} + 1` },
    })
    .returning({ count: appRateLimits.count });
  if ((rows[0]?.count ?? 0) > limit) {
    throw new HttpError(429, ErrorCode.RATE_LIMITED, "rate limit exceeded", nextDayMs);
  }
}
