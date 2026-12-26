import { and, eq, gt, isNull } from "drizzle-orm";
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
  verifyRefreshToken,
} from "./jwt.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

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

export async function issueChallenge(db: Database, account: string, devicePk: string) {
  const nonce = randomNonce();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  const text = buildAuthText(nonce, formatExp(expiresAt));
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
) {
  const jti = randomNonce();
  const access = await signAccessToken(jwtSecret, { account, deviceId, devicePk });
  const refresh = await signRefreshToken(jwtSecret, { account, deviceId, devicePk, jti });
  await db.insert(refreshTokens).values({
    id: jti,
    account,
    deviceId,
    tokenHash: hashToken(refresh),
    expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
  });
  return { access, refresh, expiresIn: ACCESS_TTL_SECONDS };
}

export async function exchangeToken(
  db: Database,
  jwtSecret: string,
  input: { account: string; devicePk: string; nonce: string; sig: string },
) {
  const challenge = await consumeChallenge(db, input.account, input.devicePk, input.nonce);
  if (!verifyDeviceSignature(input.devicePk, challenge.text, input.sig)) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "signature verification failed");
  }
  const device = await requireActiveDevice(db, input.account, input.devicePk);
  const deviceId = device.deviceId || deviceIdFromPk(input.devicePk);
  return issueTokens(db, jwtSecret, input.account, input.devicePk, deviceId);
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
    stored.revokedAt !== null ||
    stored.expiresAt.getTime() <= Date.now() ||
    stored.tokenHash !== hashToken(refreshToken) ||
    stored.account !== claims.account ||
    stored.deviceId !== claims.deviceId
  ) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "refresh token is invalid");
  }
  await requireActiveDevice(db, claims.account, claims.devicePk);
  const access = await signAccessToken(jwtSecret, {
    account: claims.account,
    deviceId: claims.deviceId,
    devicePk: claims.devicePk,
  });
  return { access };
}

export async function revokeDeviceTokens(db: Database, account: string, deviceId: string) {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.account, account), eq(refreshTokens.deviceId, deviceId)));
}
