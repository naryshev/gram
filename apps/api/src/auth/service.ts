import { and, eq, gt, isNull, or } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { authChallenges, devices, refreshTokens } from "../db/schema.js";
import { HttpError } from "../errors.js";
import {
  buildAuthText,
  deviceIdFromPk,
  formatExp,
  hashToken,
  randomNonce,
  verifyDeviceSignature,
} from "./crypto.js";
import {
  ACCESS_TTL_SECONDS,
  REFRESH_TTL_SECONDS,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from "./jwt.js";

export const CHALLENGE_TTL_MS = 2 * 60 * 1000;
/** Absolute cap: after 30 days since the last wallet signature, require wallet sign-in again. */
export const WALLET_AUTH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Idle cap: after 14 days without device auth/refresh, require wallet sign-in again. */
export const DEVICE_AUTH_IDLE_MAX_MS = 14 * 24 * 60 * 60 * 1000;

export async function findDevice(db: Database, account: string, devicePk: string) {
  const rows = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.devicePk, devicePk)))
    .limit(1);
  return rows[0];
}

export async function requireActiveDevice(db: Database, account: string, devicePk: string) {
  const device = await findDevice(db, account, devicePk);
  if (!device || device.status !== "active") {
    throw new HttpError(
      401,
      ErrorCode.DEVICE_NOT_ACTIVE,
      "device is not an active device of this account",
    );
  }
  return device;
}

export function assertDeviceAuthWindow(
  device: {
    walletAuthAt: Date | null;
    lastAuthAt: Date | null;
    linkedAt: Date | null;
    expiresAt: Date | null;
  },
  nowMs = Date.now(),
): void {
  if (device.expiresAt && device.expiresAt.getTime() <= nowMs) {
    throw new HttpError(
      401,
      ErrorCode.WALLET_REAUTH_REQUIRED,
      "wallet sign-in has expired; sign in with your wallet again",
    );
  }
  const walletAuthAt = device.walletAuthAt ?? device.linkedAt;
  if (!walletAuthAt || nowMs - walletAuthAt.getTime() > WALLET_AUTH_MAX_AGE_MS) {
    throw new HttpError(
      401,
      ErrorCode.WALLET_REAUTH_REQUIRED,
      "wallet sign-in has expired; sign in with your wallet again",
    );
  }
  const lastAuthAt = device.lastAuthAt ?? walletAuthAt;
  if (nowMs - lastAuthAt.getTime() > DEVICE_AUTH_IDLE_MAX_MS) {
    throw new HttpError(
      401,
      ErrorCode.WALLET_REAUTH_REQUIRED,
      "wallet sign-in has expired; sign in with your wallet again",
    );
  }
}

export async function issueChallenge(
  db: Database,
  account: string,
  devicePk: string,
  origin?: string,
) {
  const nonce = randomNonce();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  const deviceId = deviceIdFromPk(devicePk);
  const text = buildAuthText(nonce, formatExp(expiresAt), {
    network: "mainnet",
    account,
    deviceId,
    origin,
  });
  await db.insert(authChallenges).values({
    nonce,
    account,
    devicePk,
    text,
    expiresAt,
  });
  return { nonce, text };
}

export async function consumeChallenge(
  db: Database,
  account: string,
  devicePk: string,
  nonce: string,
) {
  const existing = await db
    .select()
    .from(authChallenges)
    .where(eq(authChallenges.nonce, nonce))
    .limit(1);
  const challenge = existing[0];
  if (!challenge || challenge.account !== account || challenge.devicePk !== devicePk) {
    throw new HttpError(401, ErrorCode.CHALLENGE_INVALID, "challenge is invalid");
  }
  if (challenge.consumedAt !== null) {
    throw new HttpError(401, ErrorCode.CHALLENGE_REPLAY, "challenge has already been used");
  }
  if (challenge.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, ErrorCode.CHALLENGE_INVALID, "challenge has expired");
  }

  const consumed = await db
    .update(authChallenges)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(authChallenges.nonce, nonce),
        isNull(authChallenges.consumedAt),
        gt(authChallenges.expiresAt, new Date()),
      ),
    )
    .returning();
  if (consumed.length === 0) {
    const again = await db
      .select()
      .from(authChallenges)
      .where(eq(authChallenges.nonce, nonce))
      .limit(1);
    if (again[0]?.consumedAt !== null && again[0]?.consumedAt !== undefined) {
      throw new HttpError(401, ErrorCode.CHALLENGE_REPLAY, "challenge has already been used");
    }
    throw new HttpError(401, ErrorCode.CHALLENGE_INVALID, "challenge has expired");
  }
  return challenge;
}

export async function issueTokens(
  db: Database,
  jwtSecret: string,
  account: string,
  devicePk: string,
  deviceId: string,
  familyId?: string,
) {
  const jti = randomNonce();
  const resolvedFamilyId = familyId ?? jti;
  const access = await signAccessToken(jwtSecret, { account, deviceId, devicePk });
  const refresh = await signRefreshToken(jwtSecret, { account, deviceId, devicePk, jti });
  await db.insert(refreshTokens).values({
    id: jti,
    account,
    deviceId,
    tokenHash: hashToken(refresh),
    familyId: resolvedFamilyId,
    expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
  });
  return { access, refresh, expiresIn: ACCESS_TTL_SECONDS, jti, familyId: resolvedFamilyId };
}

export async function exchangeToken(
  db: Database,
  jwtSecret: string,
  input: { account: string; devicePk: string; nonce: string; sig: string },
) {
  const challenge = await consumeChallenge(db, input.account, input.devicePk, input.nonce);
  const sigOk = verifyDeviceSignature(input.devicePk, challenge.text, input.sig);
  const device = await findDevice(db, input.account, input.devicePk);
  // Return an identical 401 error for an unknown device and a wrong signature so
  // unauthenticated callers cannot probe whether a devicePk is registered.
  if (!sigOk || !device) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "authentication failed");
  }
  if (device.status !== "active") {
    throw new HttpError(
      401,
      ErrorCode.DEVICE_NOT_ACTIVE,
      "device is not an active device of this account",
    );
  }
  assertDeviceAuthWindow(device);
  const deviceId = device.deviceId || deviceIdFromPk(input.devicePk);
  await db
    .update(devices)
    .set({ lastAuthAt: new Date() })
    .where(and(eq(devices.account, input.account), eq(devices.deviceId, deviceId)));
  return issueTokens(db, jwtSecret, input.account, input.devicePk, deviceId);
}

async function revokeTokenFamily(
  db: Database,
  account: string,
  deviceId: string,
  familyId: string | null | undefined,
) {
  const now = new Date();
  if (familyId) {
    await db
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(
        and(
          isNull(refreshTokens.revokedAt),
          or(
            eq(refreshTokens.familyId, familyId),
            and(eq(refreshTokens.account, account), eq(refreshTokens.deviceId, deviceId)),
          ),
        ),
      );
    return;
  }
  await revokeDeviceTokens(db, account, deviceId);
}

export async function refreshAccessToken(db: Database, jwtSecret: string, refreshToken: string) {
  let claims;
  try {
    claims = await verifyRefreshToken(jwtSecret, refreshToken);
  } catch {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token is invalid");
  }
  const rows = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.id, claims.jti))
    .limit(1);
  const stored = rows[0];
  if (
    !stored ||
    stored.tokenHash !== hashToken(refreshToken) ||
    stored.account !== claims.account ||
    stored.deviceId !== claims.deviceId
  ) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token is invalid");
  }

  // Reuse detection: if an already-rotated token is presented again, revoke the entire token family/device session.
  if (stored.replacedBy !== null) {
    await revokeTokenFamily(db, stored.account, stored.deviceId, stored.familyId ?? stored.id);
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token reuse detected");
  }

  if (stored.revokedAt !== null || stored.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token is invalid");
  }

  const device = await requireActiveDevice(db, claims.account, claims.devicePk);
  assertDeviceAuthWindow(device);

  const newJti = randomNonce();
  const familyId = stored.familyId ?? stored.id;
  const now = new Date();
  const rotated = await db
    .update(refreshTokens)
    .set({ revokedAt: now, replacedBy: newJti })
    .where(
      and(
        eq(refreshTokens.id, stored.id),
        isNull(refreshTokens.revokedAt),
        isNull(refreshTokens.replacedBy),
        gt(refreshTokens.expiresAt, now),
      ),
    )
    .returning();

  if (rotated.length === 0) {
    await revokeTokenFamily(db, stored.account, stored.deviceId, familyId);
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token reuse detected");
  }

  await db
    .update(devices)
    .set({ lastAuthAt: now })
    .where(and(eq(devices.account, claims.account), eq(devices.deviceId, claims.deviceId)));

  const access = await signAccessToken(jwtSecret, {
    account: claims.account,
    deviceId: claims.deviceId,
    devicePk: claims.devicePk,
  });
  const refresh = await signRefreshToken(jwtSecret, {
    account: claims.account,
    deviceId: claims.deviceId,
    devicePk: claims.devicePk,
    jti: newJti,
  });
  await db.insert(refreshTokens).values({
    id: newJti,
    account: claims.account,
    deviceId: claims.deviceId,
    tokenHash: hashToken(refresh),
    familyId,
    expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
  });

  return { access, refresh };
}

export async function logoutSession(db: Database, jwtSecret: string, bearerToken: string) {
  try {
    const refreshClaims = await verifyRefreshToken(jwtSecret, bearerToken);
    const rows = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.id, refreshClaims.jti))
      .limit(1);
    const stored = rows[0];
    if (
      !stored ||
      stored.tokenHash !== hashToken(bearerToken) ||
      stored.account !== refreshClaims.account ||
      stored.deviceId !== refreshClaims.deviceId
    ) {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token is invalid");
    }
    const familyId = stored.familyId ?? stored.id;
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          isNull(refreshTokens.revokedAt),
          or(eq(refreshTokens.id, stored.id), eq(refreshTokens.familyId, familyId)),
        ),
      );
    return { ok: true as const };
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }

  try {
    const accessClaims = await verifyAccessToken(jwtSecret, bearerToken);
    await revokeDeviceTokens(db, accessClaims.account, accessClaims.deviceId);
    return { ok: true as const };
  } catch {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "invalid authentication token");
  }
}

export async function revokeDeviceTokens(db: Database, account: string, deviceId: string) {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.account, account), eq(refreshTokens.deviceId, deviceId)));
}
