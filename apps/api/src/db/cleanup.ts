import { lt, lte, or } from "drizzle-orm";
import type { Database } from "./client.js";
import { sweepExpiredPendingDms } from "../pending-dms/service.js";
import {
  authChallenges,
  devicePrepares,
  idempotency,
  refreshTokens,
  notifyChallenges,
  notifyIdempotency,
  notifyMessages,
  notifyRateLimits,
  notifySeenIds,
  walletSigninChallenges,
  wsTickets,
} from "./schema.js";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const REVOKED_TOKEN_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface CleanupCounts {
  authChallenges: number;
  walletSigninChallenges: number;
  wsTickets: number;
  devicePrepares: number;
  refreshTokens: number;
  idempotency: number;
  pendingDms: number;
  notifyChallenges: number;
  notifyIdempotency: number;
  notifyMessages: number;
  notifySeenIds: number;
  notifyRateLimits: number;
}

export async function cleanupEphemeralTables(
  db: Database,
  now = new Date(),
): Promise<CleanupCounts> {
  const idempotencyCutoff = new Date(now.getTime() - IDEMPOTENCY_TTL_MS);
  const revokedCutoff = new Date(now.getTime() - REVOKED_TOKEN_RETENTION_MS);

  const [
    challenges,
    tickets,
    prepares,
    tokens,
    idemp,
    sweptPendingDms,
    walletChallenges,
    nChallenges,
    nIdemp,
    nMessages,
    nSeen,
    nRates,
  ] = await Promise.all([
    db
      .delete(authChallenges)
      .where(lte(authChallenges.expiresAt, now))
      .returning({ id: authChallenges.nonce }),
    db
      .delete(wsTickets)
      .where(lte(wsTickets.expiresAt, now))
      .returning({ id: wsTickets.ticketHash }),
    db
      .delete(devicePrepares)
      .where(lte(devicePrepares.expiresAt, now))
      .returning({ id: devicePrepares.devicePk }),
    db
      .delete(refreshTokens)
      .where(or(lte(refreshTokens.expiresAt, now), lt(refreshTokens.revokedAt, revokedCutoff)))
      .returning({ id: refreshTokens.id }),
    db
      .delete(idempotency)
      .where(lt(idempotency.createdAt, idempotencyCutoff))
      .returning({ id: idempotency.key }),
    sweepExpiredPendingDms(db, now),
    db
      .delete(walletSigninChallenges)
      .where(lte(walletSigninChallenges.expiresAt, now))
      .returning({ id: walletSigninChallenges.nonce }),
    db
      .delete(notifyChallenges)
      .where(lte(notifyChallenges.expiresAt, now))
      .returning({ id: notifyChallenges.challengeId }),
    db
      .delete(notifyIdempotency)
      .where(lte(notifyIdempotency.expiresAt, now))
      .returning({ id: notifyIdempotency.idempotencyKey }),
    db
      .delete(notifyMessages)
      .where(lte(notifyMessages.expiresAt, now))
      .returning({ id: notifyMessages.notificationId }),
    db
      .delete(notifySeenIds)
      .where(lte(notifySeenIds.expiresAt, now))
      .returning({ id: notifySeenIds.notificationId }),
    db
      .delete(notifyRateLimits)
      .where(lte(notifyRateLimits.expiresAt, now))
      .returning({ id: notifyRateLimits.bucketKey }),
  ]);

  return {
    authChallenges: challenges.length,
    walletSigninChallenges: walletChallenges.length,
    wsTickets: tickets.length,
    devicePrepares: prepares.length,
    refreshTokens: tokens.length,
    idempotency: idemp.length,
    pendingDms: sweptPendingDms,
    notifyChallenges: nChallenges.length,
    notifyIdempotency: nIdemp.length,
    notifyMessages: nMessages.length,
    notifySeenIds: nSeen.length,
    notifyRateLimits: nRates.length,
  };
}

export class EphemeralCleanupWorker {
  private readonly db: Database;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(db: Database, intervalMs = 15 * 60 * 1000) {
    this.db = db;
    this.intervalMs = intervalMs;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void cleanupEphemeralTables(this.db)
        .catch(() => undefined)
        .finally(() => {
          this.running = false;
        });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
