import { lt, lte, or } from "drizzle-orm";
import type { Database } from "./client.js";
import { sweepExpiredPendingDms } from "../pending-dms/service.js";
import { sweepHistoryBackupDeletes } from "../history-backup/service.js";
import type { BlobStore } from "../blobs/store.js";
import {
  authChallenges,
  devicePrepares,
  idempotency,
  refreshTokens,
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
}

export async function cleanupEphemeralTables(
  db: Database,
  now = new Date(),
): Promise<CleanupCounts> {
  const idempotencyCutoff = new Date(now.getTime() - IDEMPOTENCY_TTL_MS);
  const revokedCutoff = new Date(now.getTime() - REVOKED_TOKEN_RETENTION_MS);

  const [challenges, tickets, prepares, tokens, idemp, sweptPendingDms, walletChallenges] = await Promise.all([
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
  ]);

  return {
    authChallenges: challenges.length,
    walletSigninChallenges: walletChallenges.length,
    wsTickets: tickets.length,
    devicePrepares: prepares.length,
    refreshTokens: tokens.length,
    idempotency: idemp.length,
    pendingDms: sweptPendingDms,
  };
}

export class EphemeralCleanupWorker {
  private readonly db: Database;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  private readonly blobs: BlobStore | null;

  constructor(db: Database, intervalMs = 15 * 60 * 1000, blobs: BlobStore | null = null) {
    this.db = db;
    this.intervalMs = intervalMs;
    this.blobs = blobs;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await cleanupEphemeralTables(this.db);
    } catch (cause) {
      console.error("ephemeral cleanup failed", cause);
    }
    try {
      if (this.blobs) await sweepHistoryBackupDeletes(this.db, this.blobs);
    } catch (cause) {
      console.error("history backup sweep failed", cause);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
