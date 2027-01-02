import { and, eq, isNull, sql } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import {
  KEYPACKAGES_CLAIM_BATCH_MAX_DEVICES,
  KEYPACKAGES_PUT_MAX,
} from "@gram/api-client";
import { decodeBase64Url } from "@gram/protocol";
import type { Database } from "../db/client.js";
import { devices, keyPackages } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";

const MAX_KEYPACKAGE_BYTES = 4096;

function isLockTimeout(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && (current as { code?: string }).code === "55P03") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export async function putKeyPackages(
  db: Database,
  account: string,
  deviceId: string,
  packages: string[],
  lastResort: boolean,
) {
  if (packages.length === 0 || packages.length > KEYPACKAGES_PUT_MAX) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "packages must contain 1 to 50 items");
  }
  const device = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.deviceId, deviceId)))
    .limit(1);
  if (!device[0] || device[0].status !== "active") {
    throw new HttpError(401, ErrorCode.DEVICE_NOT_ACTIVE, "device is not active");
  }
  const rows: Array<{
    id: string;
    account: string;
    deviceId: string;
    blob: string;
    lastResort: boolean;
  }> = [];
  for (let i = 0; i < packages.length; i++) {
    const blob = packages[i];
    if (!blob) continue;
    const raw = decodeBase64Url(blob);
    if (!raw || raw.length === 0 || raw.length > MAX_KEYPACKAGE_BYTES) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "key package bytes are invalid");
    }
    rows.push({
      id: randomNonce(),
      account,
      deviceId,
      blob,
      lastResort: lastResort && i === packages.length - 1,
    });
  }
  if (rows.length === 0) return { stored: 0 };

  const hasLastResort = rows.some((row) => row.lastResort);
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '3s'`);
      if (hasLastResort) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`gram:kp:${account}:${deviceId}`}, 0))`,
        );
        await tx
          .delete(keyPackages)
          .where(
            and(
              eq(keyPackages.account, account),
              eq(keyPackages.deviceId, deviceId),
              eq(keyPackages.lastResort, true),
              isNull(keyPackages.claimedAt),
            ),
          );
      }
      await tx.insert(keyPackages).values(rows);
    });
  } catch (error) {
    if (isLockTimeout(error)) {
      throw new HttpError(409, ErrorCode.CONFLICT, "key package upload is busy; retry", Date.now() + 1000);
    }
    throw error;
  }
  return { stored: rows.length };
}

async function claimOne(
  db: Database,
  account: string,
  deviceId: string,
): Promise<{ blob: string; lastResort: boolean } | null> {
  const claimed = await db.execute(sql`
    UPDATE key_packages
    SET claimed_at = now()
    WHERE id = (
      SELECT id FROM key_packages
      WHERE account = ${account}
        AND device_id = ${deviceId}
        AND last_resort = false
        AND claimed_at IS NULL
      ORDER BY id
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING blob
  `);
  const row = (claimed as unknown as Array<{ blob: string }>)[0];
  if (row?.blob) return { blob: row.blob, lastResort: false };
  const fallback = await db
    .select()
    .from(keyPackages)
    .where(
      and(
        eq(keyPackages.account, account),
        eq(keyPackages.deviceId, deviceId),
        eq(keyPackages.lastResort, true),
      ),
    )
    .limit(1);
  if (fallback[0]) return { blob: fallback[0].blob, lastResort: true };
  return null;
}

async function activeDevices(db: Database, account: string) {
  const rows = await db.select().from(devices).where(eq(devices.account, account));
  return rows.filter((row) => row.status === "active");
}

export async function claimKeyPackage(
  db: Database,
  account: string,
  deviceId?: string,
) {
  const active = await activeDevices(db, account);
  if (active.length === 0) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "account has no active devices");
  }
  const target = deviceId ? active.find((row) => row.deviceId === deviceId) : active[0];
  if (!target) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "device is not active");
  }
  const claimed = await db.transaction(async (tx) => claimOne(tx as unknown as Database, account, target.deviceId));
  if (!claimed) throw new HttpError(404, ErrorCode.NOT_FOUND, "no key package available");
  return {
    account,
    deviceId: target.deviceId,
    keyPackage: claimed.blob,
    lastResort: claimed.lastResort,
  };
}

export async function claimKeyPackageBatch(db: Database, accounts: string[]) {
  const results: Array<{
    account: string;
    deviceId: string;
    keyPackage?: string;
    status: "ok" | "last-resort" | "none" | "inactive";
  }> = [];
  for (const account of accounts) {
    const rows = await db.select().from(devices).where(eq(devices.account, account));
    if (rows.length === 0) {
      continue;
    }
    for (const device of rows) {
      if (results.length >= KEYPACKAGES_CLAIM_BATCH_MAX_DEVICES) break;
      if (device.status !== "active") {
        results.push({ account, deviceId: device.deviceId, status: "inactive" });
        continue;
      }
      const claimed = await db.transaction(async (tx) =>
        claimOne(tx as unknown as Database, account, device.deviceId),
      );
      if (!claimed) {
        results.push({ account, deviceId: device.deviceId, status: "none" });
      } else {
        results.push({
          account,
          deviceId: device.deviceId,
          keyPackage: claimed.blob,
          status: claimed.lastResort ? "last-resort" : "ok",
        });
      }
    }
  }
  return { results };
}

export async function countKeyPackages(db: Database, account: string, deviceId: string) {
  const rows = await db
    .select()
    .from(keyPackages)
    .where(
      and(
        eq(keyPackages.account, account),
        eq(keyPackages.deviceId, deviceId),
        eq(keyPackages.lastResort, false),
        isNull(keyPackages.claimedAt),
      ),
    );
  return { remaining: rows.length };
}
