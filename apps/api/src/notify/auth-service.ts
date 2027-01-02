import { and, eq, isNull } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import { verifyWalletSigninSignature } from "../crypto/wallet-signin.js";
import type { Database } from "../db/client.js";
import { notifyApiKeys, notifyChallenges, notifyDapps } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import {
  NOTIFY_API_KEY_TTL_MS,
  NOTIFY_CHALLENGE_TTL_MS,
  buildNotifyAuthKeyText,
  buildNotifyRevokeAllText,
  formatUtcSecond,
  generateChallengeId,
  generateNonceHex,
  generateNotifyApiKey,
  verifyNotifyApiKeyHash,
} from "./crypto.js";
import { notFoundError } from "./registry-service.js";

const API_KEY_PATTERN = /^gnk_([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;

export interface AuthenticatedDapp {
  dappId: string;
  ownerAccount: string;
  keyId: string;
  senderClass: "standard" | "official";
}

function dappUnauthorized(): HttpError {
  return new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
}

async function fetchAccountKeyOrUnavailable(runtime: ApiRuntime, account: string) {
  try {
    return await runtime.relay.getAccountKey(account);
  } catch {
    throw new HttpError(503, ErrorCode.UNAVAILABLE, "mirror node unavailable");
  }
}

export async function createDappAuthChallenge(
  db: Database,
  config: ApiConfig,
  dappId: string,
  now = new Date(),
) {
  const rows = await db
    .select()
    .from(notifyDapps)
    .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.status, "approved")))
    .limit(1);
  const dapp = rows[0];
  if (!dapp) throw notFoundError();

  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcSecond(expiresAtDate);
  const text = buildNotifyAuthKeyText({
    domain: config.walletSigninDomain,
    dappId: dapp.dappId,
    account: dapp.account,
    nonce,
    expiresAt,
  });

  await db.insert(notifyChallenges).values({
    challengeId,
    kind: "auth_key",
    dappId: dapp.dappId,
    account: dapp.account,
    payload: { dappId: dapp.dappId, account: dapp.account },
    text,
    expiresAt: expiresAtDate,
  });

  return { challengeId, text, expiresAt };
}

export async function issueDappApiKey(
  db: Database,
  runtime: ApiRuntime,
  input: { challengeId: string; walletSignature: string },
  now = new Date(),
) {
  const rows = await db
    .select()
    .from(notifyChallenges)
    .where(and(eq(notifyChallenges.challengeId, input.challengeId), eq(notifyChallenges.kind, "auth_key")))
    .limit(1);
  const challenge = rows[0];
  if (!challenge || challenge.consumedAt !== null || challenge.expiresAt <= now || !challenge.dappId) {
    throw dappUnauthorized();
  }

  const dappRows = await db
    .select()
    .from(notifyDapps)
    .where(and(eq(notifyDapps.dappId, challenge.dappId), eq(notifyDapps.status, "approved")))
    .limit(1);
  const dapp = dappRows[0];
  if (!dapp) throw dappUnauthorized();

  const accountKey = await fetchAccountKeyOrUnavailable(runtime, dapp.account);
  if (
    accountKey.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({
      text: challenge.text,
      signatureB64url: input.walletSignature,
      key: accountKey,
    })
  ) {
    throw dappUnauthorized();
  }

  const generated = generateNotifyApiKey();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_API_KEY_TTL_MS);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const consumed = await txDb
      .update(notifyChallenges)
      .set({ consumedAt: now })
      .where(and(eq(notifyChallenges.challengeId, input.challengeId), isNull(notifyChallenges.consumedAt)))
      .returning({ id: notifyChallenges.challengeId });
    if (consumed.length === 0) throw dappUnauthorized();

    // Re-check approval inside tx and revoke any existing active key (B7: 1 active key per dApp)
    const live = await txDb
      .select({ dappId: notifyDapps.dappId })
      .from(notifyDapps)
      .where(and(eq(notifyDapps.dappId, dapp.dappId), eq(notifyDapps.status, "approved")))
      .limit(1);
    if (live.length === 0) throw dappUnauthorized();

    await txDb
      .update(notifyApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(notifyApiKeys.dappId, dapp.dappId), isNull(notifyApiKeys.revokedAt)));

    await txDb.insert(notifyApiKeys).values({
      keyId: generated.keyId,
      dappId: dapp.dappId,
      keyHash: generated.keyHash,
      scope: "notify:send",
      expiresAt: expiresAtDate,
      revokedAt: null,
      createdAt: now,
    });

    return {
      keyId: generated.keyId,
      apiKey: generated.apiKey,
      scope: "notify:send" as const,
      dappId: dapp.dappId,
      expiresAt: formatUtcSecond(expiresAtDate),
    };
  });
}

export async function authenticateDappBearer(
  db: Database,
  authorizationHeader: string | undefined,
  now = new Date(),
): Promise<AuthenticatedDapp> {
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    throw dappUnauthorized();
  }
  const token = authorizationHeader.slice("Bearer ".length).trim();
  const match = API_KEY_PATTERN.exec(token);
  if (!match) throw dappUnauthorized();
  const keyId = match[1]!;

  const rows = await db
    .select({
      keyId: notifyApiKeys.keyId,
      dappId: notifyApiKeys.dappId,
      keyHash: notifyApiKeys.keyHash,
      expiresAt: notifyApiKeys.expiresAt,
      revokedAt: notifyApiKeys.revokedAt,
      dappStatus: notifyDapps.status,
      ownerAccount: notifyDapps.account,
      senderClass: notifyDapps.senderClass,
    })
    .from(notifyApiKeys)
    .innerJoin(notifyDapps, eq(notifyApiKeys.dappId, notifyDapps.dappId))
    .where(eq(notifyApiKeys.keyId, keyId))
    .limit(1);

  const row = rows[0];
  if (
    !row ||
    row.revokedAt !== null ||
    row.expiresAt <= now ||
    row.dappStatus !== "approved" ||
    !verifyNotifyApiKeyHash(token, row.keyHash)
  ) {
    throw dappUnauthorized();
  }

  return {
    dappId: row.dappId,
    ownerAccount: row.ownerAccount,
    keyId: row.keyId,
    senderClass: row.senderClass as "standard" | "official",
  };
}

export async function rotateDappApiKey(
  db: Database,
  dapp: AuthenticatedDapp,
  now = new Date(),
) {
  const generated = generateNotifyApiKey();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_API_KEY_TTL_MS);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const revoked = await txDb
      .update(notifyApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(notifyApiKeys.keyId, dapp.keyId), isNull(notifyApiKeys.revokedAt)))
      .returning({ keyId: notifyApiKeys.keyId });
    if (revoked.length === 0) throw dappUnauthorized();

    await txDb.insert(notifyApiKeys).values({
      keyId: generated.keyId,
      dappId: dapp.dappId,
      keyHash: generated.keyHash,
      scope: "notify:send",
      expiresAt: expiresAtDate,
      revokedAt: null,
      createdAt: now,
    });

    return {
      keyId: generated.keyId,
      apiKey: generated.apiKey,
      scope: "notify:send" as const,
      dappId: dapp.dappId,
      expiresAt: formatUtcSecond(expiresAtDate),
    };
  });
}

export async function revokeCurrentDappApiKey(
  db: Database,
  dapp: AuthenticatedDapp,
  now = new Date(),
): Promise<void> {
  await db
    .update(notifyApiKeys)
    .set({ revokedAt: now })
    .where(and(eq(notifyApiKeys.keyId, dapp.keyId), isNull(notifyApiKeys.revokedAt)));
}

export async function createRevokeAllChallenge(
  db: Database,
  config: ApiConfig,
  dappId: string,
  now = new Date(),
) {
  const rows = await db
    .select()
    .from(notifyDapps)
    .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.status, "approved")))
    .limit(1);
  const dapp = rows[0];
  if (!dapp) throw notFoundError();

  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcSecond(expiresAtDate);
  const text = buildNotifyRevokeAllText({
    domain: config.walletSigninDomain,
    dappId: dapp.dappId,
    account: dapp.account,
    nonce,
    expiresAt,
  });

  await db.insert(notifyChallenges).values({
    challengeId,
    kind: "revoke_all",
    dappId: dapp.dappId,
    account: dapp.account,
    payload: { dappId: dapp.dappId, account: dapp.account },
    text,
    expiresAt: expiresAtDate,
  });

  return { challengeId, text, expiresAt };
}

export async function revokeAllDappApiKeys(
  db: Database,
  runtime: ApiRuntime,
  input: { challengeId: string; walletSignature: string },
  now = new Date(),
): Promise<{ revoked: number }> {
  const rows = await db
    .select()
    .from(notifyChallenges)
    .where(and(eq(notifyChallenges.challengeId, input.challengeId), eq(notifyChallenges.kind, "revoke_all")))
    .limit(1);
  const challenge = rows[0];
  if (!challenge || challenge.consumedAt !== null || challenge.expiresAt <= now || !challenge.dappId) {
    throw dappUnauthorized();
  }

  const accountKey = await fetchAccountKeyOrUnavailable(runtime, challenge.account);
  if (
    accountKey.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({
      text: challenge.text,
      signatureB64url: input.walletSignature,
      key: accountKey,
    })
  ) {
    throw dappUnauthorized();
  }

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const consumed = await txDb
      .update(notifyChallenges)
      .set({ consumedAt: now })
      .where(and(eq(notifyChallenges.challengeId, input.challengeId), isNull(notifyChallenges.consumedAt)))
      .returning({ id: notifyChallenges.challengeId });
    if (consumed.length === 0) throw dappUnauthorized();

    const revoked = await txDb
      .update(notifyApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(notifyApiKeys.dappId, challenge.dappId!), isNull(notifyApiKeys.revokedAt)))
      .returning({ keyId: notifyApiKeys.keyId });

    return { revoked: revoked.length };
  });
}
