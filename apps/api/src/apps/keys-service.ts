import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { ErrorCode, type App, type AppKeyScope } from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import type { ApiConfig } from "../config.js";
import { verifyWalletSigninSignature } from "../crypto/wallet-signin.js";
import type { Database } from "../db/client.js";
import { appApiKeys, appAudit, appChallenges, apps } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import {
  APP_API_KEY_TTL_MS,
  APP_CHALLENGE_TTL_MS,
  buildAppManageText,
  buildAppRevokeAllText,
  formatUtcMillis,
  formatUtcSecond,
  generateAppApiKey,
  generateChallengeId,
  generateNonceHex,
  requestHash,
  verifyAppApiKeyHash,
} from "./crypto.js";
import { appClaimConflict, fetchAccountKeyOrUnavailable, notFoundError, revokeAppKeys, rowToApp } from "./registry-service.js";
import { hitAppDailyQuota } from "./quotas.js";

type Actor = { account: string; deviceId: string };
type AppRow = typeof apps.$inferSelect;

function unauthorized(message = "app authentication failed"): HttpError {
  return new HttpError(401, ErrorCode.UNAUTHORIZED, message);
}

async function ownedApp(db: Database, appId: string, account: string): Promise<AppRow> {
  const row = (await db.select().from(apps).where(eq(apps.appId, appId)).limit(1))[0];
  if (!row || row.account !== account) throw notFoundError();
  return row;
}

export async function appendOwnerAudit(
  db: Database,
  appId: string,
  actor: Actor,
  action: string,
  revision: number,
  detail: unknown,
  now: Date,
): Promise<void> {
  await db.insert(appAudit).values({
    appId,
    actorAccount: actor.account,
    actorDeviceId: actor.deviceId,
    action,
    revision,
    detail: detail ?? null,
    createdAt: now,
  });
}

export type ManageAction = "update_domains" | "update_origins" | "update_capabilities" | "issue_key";

export async function createManageChallenge(
  db: Database,
  config: ApiConfig,
  actor: Actor,
  appId: string,
  input: { action: ManageAction; revision: number; requestHash: string },
  now = new Date(),
) {
  const app = await ownedApp(db, appId, actor.account);
  if (app.revision !== input.revision) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + APP_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcMillis(expiresAtDate);
  const text = buildAppManageText({
    domain: config.walletSigninDomain,
    appId,
    action: input.action,
    revision: input.revision,
    requestHash: input.requestHash,
    nonce,
    expiresAt,
  });
  await db.insert(appChallenges).values({
    challengeId,
    kind: "manage",
    appId,
    account: actor.account,
    payload: { action: input.action, appId, revision: input.revision, requestHash: input.requestHash, nonce, expiresAt },
    text,
    expiresAt: expiresAtDate,
  });
  return { challengeId, text, expiresAt };
}

type ManagePayload = {
  action: string;
  appId: string;
  revision: number;
  requestHash: string;
  nonce: string;
  expiresAt: string;
};

async function consumeManageChallenge(
  txDb: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  input: {
    ownerAccount: string;
    appId: string;
    action: ManageAction;
    revision: number;
    requestHash: string;
    challengeId: string;
    walletSignature: string;
  },
  now: Date,
): Promise<void> {
  const ch = (
    await txDb
      .select()
      .from(appChallenges)
      .where(
        and(
          eq(appChallenges.challengeId, input.challengeId),
          eq(appChallenges.kind, "manage"),
          eq(appChallenges.account, input.ownerAccount),
        ),
      )
      .limit(1)
  )[0];
  if (!ch || ch.consumedAt !== null || ch.expiresAt <= now) throw unauthorized("owner wallet signature failed");
  const p = ch.payload as ManagePayload;
  if (
    p.action !== input.action ||
    p.appId !== input.appId ||
    p.revision !== input.revision ||
    p.requestHash !== input.requestHash
  ) {
    throw unauthorized("owner wallet signature failed");
  }
  const rebuilt = buildAppManageText({
    domain: config.walletSigninDomain,
    appId: input.appId,
    action: input.action,
    revision: input.revision,
    requestHash: input.requestHash,
    nonce: p.nonce,
    expiresAt: p.expiresAt,
  });
  if (rebuilt !== ch.text) throw unauthorized("owner wallet signature failed");
  const key = await fetchAccountKeyOrUnavailable(runtime, input.ownerAccount);
  if (
    key.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({ text: ch.text, signatureB64url: input.walletSignature, key })
  ) {
    throw unauthorized("owner wallet signature failed");
  }
  const consumed = await txDb
    .update(appChallenges)
    .set({ consumedAt: now })
    .where(and(eq(appChallenges.challengeId, input.challengeId), isNull(appChallenges.consumedAt)))
    .returning({ id: appChallenges.challengeId });
  if (consumed.length === 0) throw unauthorized("owner wallet signature failed");
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function originHost(origin: string): string {
  return new URL(origin).hostname.toLowerCase();
}

export async function patchApp(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  actor: Actor,
  appId: string,
  input: {
    revision: number;
    challengeId: string;
    walletSignature: string;
    domains?: string[];
    embedOrigins?: string[];
    capabilities?: string[];
  },
  now = new Date(),
): Promise<App> {
  const action: ManageAction =
    input.domains !== undefined ? "update_domains" : input.embedOrigins !== undefined ? "update_origins" : "update_capabilities";
  const values = sorted(input.domains ?? input.embedOrigins ?? input.capabilities ?? []);
  const hashKey = action === "update_domains" ? "domains" : action === "update_origins" ? "embedOrigins" : "capabilities";
  const expectedHash = requestHash([hashKey, values]);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await txDb.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"app:" + appId}))`);
    const app = await ownedApp(txDb, appId, actor.account);
    if (app.revision !== input.revision) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    if (app.status === "rejected") throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");

    await consumeManageChallenge(
      txDb,
      runtime,
      config,
      {
        ownerAccount: actor.account,
        appId,
        action,
        revision: input.revision,
        requestHash: expectedHash,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );

    const set: Partial<typeof apps.$inferInsert> = { revision: app.revision + 1, updatedAt: now };
    if (action === "update_domains") {
      set.domains = values;
      set.status = "pending";
      set.lastVerifiedAt = null;
    } else if (action === "update_origins") {
      if (values.some((o) => !app.domains.includes(originHost(o)))) {
        throw new HttpError(409, ErrorCode.CONFLICT, "embed origin host is not a verified domain");
      }
      set.embedOrigins = values;
    } else {
      const added = values.some((c) => !app.capabilities.includes(c));
      if (app.status === "approved" && values.length === 0) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "approved app requires at least one capability");
      }
      set.capabilities = values;
      if (added) set.status = "pending";
    }
    const returnsToPending = set.status === "pending" && app.status !== "pending";
    let updatedRows: (typeof apps.$inferSelect)[];
    try {
      updatedRows = await txDb
        .update(apps)
        .set(set)
        .where(and(eq(apps.appId, appId), eq(apps.revision, input.revision)))
        .returning();
    } catch (err) {
      throw appClaimConflict(err) ?? err;
    }
    const updated = updatedRows[0];
    if (!updated) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    if (returnsToPending || (set.status === "pending" && app.status === "approved")) {
      await revokeAppKeys(txDb, appId, now);
    }
    if (action === "update_domains" || action === "update_capabilities") {
      if (app.status === "approved" && set.status !== "pending") {
        // capability removal only: keys stay valid
      } else if (app.status !== "approved") {
        await revokeAppKeys(txDb, appId, now);
      }
    }
    await appendOwnerAudit(txDb, appId, actor, action, updated.revision, { [hashKey]: values }, now);
    return rowToApp(updated);
  });
}

const MAX_ACTIVE_KEYS = 5;

async function activeKeyCount(db: Database, appId: string, now: Date): Promise<number> {
  const rows = await db
    .select({ keyId: appApiKeys.keyId })
    .from(appApiKeys)
    .where(and(eq(appApiKeys.appId, appId), isNull(appApiKeys.revokedAt), gt(appApiKeys.expiresAt, now)));
  return rows.length;
}

export async function issueAppKey(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  actor: Actor,
  appId: string,
  input: { challengeId: string; walletSignature: string; scopes: AppKeyScope[] },
  now = new Date(),
) {
  await ownedApp(db, appId, actor.account);
  await hitAppDailyQuota(db, `msg:key-issue:${appId}`, 10);
  const scopes = sorted(input.scopes) as AppKeyScope[];
  const expectedHash = requestHash(["scopes", scopes]);
  const generated = generateAppApiKey();
  const expiresAtDate = new Date(now.getTime() + APP_API_KEY_TTL_MS);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await txDb.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"app:" + appId}))`);
    const app = await ownedApp(txDb, appId, actor.account);
    if (app.status !== "approved") throw new HttpError(409, ErrorCode.CONFLICT, "app is not approved");
    const ch = (
      await txDb
        .select({ payload: appChallenges.payload })
        .from(appChallenges)
        .where(and(eq(appChallenges.challengeId, input.challengeId), eq(appChallenges.kind, "manage")))
        .limit(1)
    )[0];
    const revision = (ch?.payload as ManagePayload | undefined)?.revision ?? -1;
    if (revision !== app.revision) throw unauthorized("owner wallet signature failed");
    await consumeManageChallenge(
      txDb,
      runtime,
      config,
      {
        ownerAccount: actor.account,
        appId,
        action: "issue_key",
        revision,
        requestHash: expectedHash,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );
    if ((await activeKeyCount(txDb, appId, now)) >= MAX_ACTIVE_KEYS) {
      throw new HttpError(409, ErrorCode.APP_KEY_CAP, "active API key limit reached");
    }
    await txDb.insert(appApiKeys).values({
      keyId: generated.keyId,
      appId,
      keyHash: generated.keyHash,
      scopes,
      expiresAt: expiresAtDate,
      createdAt: now,
    });
    await appendOwnerAudit(txDb, appId, actor, "issue_key", app.revision, { keyId: generated.keyId, scopes }, now);
    return {
      keyId: generated.keyId,
      apiKey: generated.apiKey,
      scopes,
      appId,
      expiresAt: formatUtcSecond(expiresAtDate),
    };
  });
}

export async function listAppKeys(db: Database, actor: Actor, appId: string) {
  await ownedApp(db, appId, actor.account);
  const rows = await db.select().from(appApiKeys).where(eq(appApiKeys.appId, appId)).orderBy(desc(appApiKeys.createdAt));
  return {
    keys: rows.map((r) => ({
      keyId: r.keyId,
      scopes: r.scopes as AppKeyScope[],
      createdAt: formatUtcSecond(r.createdAt),
      expiresAt: formatUtcSecond(r.expiresAt),
      lastUsedAt: r.lastUsedAt ? formatUtcSecond(r.lastUsedAt) : null,
      revokedAt: r.revokedAt ? formatUtcSecond(r.revokedAt) : null,
    })),
  };
}

export async function deleteAppKey(db: Database, actor: Actor, appId: string, keyId: string, now = new Date()) {
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const app = await ownedApp(txDb, appId, actor.account);
    const revoked = await txDb
      .update(appApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(appApiKeys.appId, appId), eq(appApiKeys.keyId, keyId), isNull(appApiKeys.revokedAt)))
      .returning({ keyId: appApiKeys.keyId });
    if (revoked.length === 0) throw notFoundError();
    await appendOwnerAudit(txDb, appId, actor, "revoke_key", app.revision, { keyId }, now);
  });
}

export async function createRevokeAllChallenge(db: Database, config: ApiConfig, appId: string, now = new Date()) {
  const app = (await db.select().from(apps).where(eq(apps.appId, appId)).limit(1))[0];
  if (!app) throw notFoundError();
  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + APP_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcMillis(expiresAtDate);
  const text = buildAppRevokeAllText({
    domain: config.walletSigninDomain,
    appId,
    ownerAccount: app.account,
    nonce,
    expiresAt,
  });
  await db.insert(appChallenges).values({
    challengeId,
    kind: "revoke_all",
    appId,
    account: app.account,
    payload: { appId, ownerAccount: app.account, nonce, expiresAt },
    text,
    expiresAt: expiresAtDate,
  });
  return { challengeId, text, expiresAt };
}

export async function revokeAllAppKeys(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  appId: string,
  input: { challengeId: string; walletSignature: string },
  now = new Date(),
): Promise<{ revoked: number }> {
  const ch = (
    await db
      .select()
      .from(appChallenges)
      .where(and(eq(appChallenges.challengeId, input.challengeId), eq(appChallenges.kind, "revoke_all"), eq(appChallenges.appId, appId)))
      .limit(1)
  )[0];
  if (!ch || ch.consumedAt !== null || ch.expiresAt <= now) throw unauthorized();
  const p = ch.payload as { appId: string; ownerAccount: string; nonce: string; expiresAt: string };
  const rebuilt = buildAppRevokeAllText({
    domain: config.walletSigninDomain,
    appId,
    ownerAccount: p.ownerAccount,
    nonce: p.nonce,
    expiresAt: p.expiresAt,
  });
  if (rebuilt !== ch.text) throw unauthorized();
  const key = await fetchAccountKeyOrUnavailable(runtime, p.ownerAccount);
  if (
    key.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({ text: ch.text, signatureB64url: input.walletSignature, key })
  ) {
    throw unauthorized();
  }
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const consumed = await txDb
      .update(appChallenges)
      .set({ consumedAt: now })
      .where(and(eq(appChallenges.challengeId, input.challengeId), isNull(appChallenges.consumedAt)))
      .returning({ id: appChallenges.challengeId });
    if (consumed.length === 0) throw unauthorized();
    const app = (await txDb.select().from(apps).where(eq(apps.appId, appId)).limit(1))[0];
    if (!app || app.account !== p.ownerAccount) throw unauthorized();
    const revoked = await revokeAppKeys(txDb, appId, now);
    await appendOwnerAudit(txDb, appId, { account: app.account, deviceId: "" }, "revoke_all_keys", app.revision, { revoked }, now);
    return { revoked };
  });
}

export async function listOwnerAudit(db: Database, actor: Actor, appId: string, query: { cursor?: string; limit: number }) {
  await ownedApp(db, appId, actor.account);
  let cursorId: number | null = null;
  if (query.cursor) {
    const raw = decodeBase64Url(query.cursor);
    const parsed = raw ? Number(Buffer.from(raw).toString("utf8")) : NaN;
    if (!Number.isInteger(parsed) || parsed <= 0) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    cursorId = parsed;
  }
  const rows = await db
    .select()
    .from(appAudit)
    .where(cursorId !== null ? and(eq(appAudit.appId, appId), sql`${appAudit.id} < ${cursorId}`) : eq(appAudit.appId, appId))
    .orderBy(desc(appAudit.id))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0 ? encodeBase64Url(Buffer.from(String(page[page.length - 1]!.id), "utf8")) : null;
  return {
    entries: page.map((r) => ({
      id: r.id,
      actorAccount: r.actorAccount,
      actorDevice: r.actorDeviceId || null,
      action: r.action,
      revision: r.revision,
      ...(r.detail !== null && r.detail !== undefined ? { detail: r.detail } : {}),
      createdAt: formatUtcSecond(r.createdAt),
    })),
    nextCursor,
  };
}

const API_KEY_PATTERN = /^gnk_([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;

export interface AuthenticatedAppKey {
  appId: string;
  keyId: string;
  scopes: AppKeyScope[];
  capabilities: string[];
}

function appUnauthorized(): HttpError {
  return new HttpError(401, ErrorCode.APP_UNAUTHORIZED, "app authentication failed");
}

export async function authenticateAppKey(
  db: Database,
  authorizationHeader: string | undefined,
  requiredScope?: AppKeyScope,
  now = new Date(),
): Promise<AuthenticatedAppKey> {
  if (!authorizationHeader?.startsWith("Bearer ")) throw appUnauthorized();
  const token = authorizationHeader.slice(7).trim();
  const match = API_KEY_PATTERN.exec(token);
  if (!match) throw appUnauthorized();
  const row = (
    await db
      .select({
        keyId: appApiKeys.keyId,
        appId: appApiKeys.appId,
        keyHash: appApiKeys.keyHash,
        scopes: appApiKeys.scopes,
        expiresAt: appApiKeys.expiresAt,
        revokedAt: appApiKeys.revokedAt,
        lastUsedAt: appApiKeys.lastUsedAt,
        status: apps.status,
        capabilities: apps.capabilities,
      })
      .from(appApiKeys)
      .innerJoin(apps, eq(appApiKeys.appId, apps.appId))
      .where(eq(appApiKeys.keyId, match[1]!))
      .limit(1)
  )[0];
  if (
    !row ||
    row.revokedAt !== null ||
    row.expiresAt <= now ||
    row.status !== "approved" ||
    !verifyAppApiKeyHash(token, row.keyHash) ||
    (requiredScope !== undefined && !row.scopes.includes(requiredScope))
  ) {
    throw appUnauthorized();
  }
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() >= 60_000) {
    await db.update(appApiKeys).set({ lastUsedAt: now }).where(eq(appApiKeys.keyId, row.keyId));
  }
  return { appId: row.appId, keyId: row.keyId, scopes: row.scopes as AppKeyScope[], capabilities: row.capabilities };
}

export async function rotateCurrentKey(db: Database, key: AuthenticatedAppKey, now = new Date()) {
  const generated = generateAppApiKey();
  const expiresAtDate = new Date(now.getTime() + APP_API_KEY_TTL_MS);
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const revoked = await txDb
      .update(appApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(appApiKeys.keyId, key.keyId), isNull(appApiKeys.revokedAt)))
      .returning({ keyId: appApiKeys.keyId });
    if (revoked.length === 0) throw appUnauthorized();
    await txDb.insert(appApiKeys).values({
      keyId: generated.keyId,
      appId: key.appId,
      keyHash: generated.keyHash,
      scopes: key.scopes,
      expiresAt: expiresAtDate,
      createdAt: now,
    });
    return {
      keyId: generated.keyId,
      apiKey: generated.apiKey,
      scopes: key.scopes,
      appId: key.appId,
      expiresAt: formatUtcSecond(expiresAtDate),
    };
  });
}

export async function revokeCurrentKey(db: Database, key: AuthenticatedAppKey, now = new Date()): Promise<void> {
  await db
    .update(appApiKeys)
    .set({ revokedAt: now })
    .where(and(eq(appApiKeys.keyId, key.keyId), isNull(appApiKeys.revokedAt)));
}

export { or };
