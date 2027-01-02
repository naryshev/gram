import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  ErrorCode,
  type App,
  type AppCapability,
  type AppStatus,
} from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { secureDomainProofFetch } from "./domain-fetch.js";
import type { ApiConfig } from "../config.js";
import { verifyWalletSigninSignature } from "../crypto/wallet-signin.js";
import type { Database } from "../db/client.js";
import { appAdminAudit, appApiKeys, appAudit, appChallenges, appReverifyState, apps } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import {
  APP_CHALLENGE_TTL_MS,
  buildAppAdminText,
  buildAppRegistrationText,
  confusableSkeleton,
  formatUtcMillis,
  formatUtcSecond,
  generateAppId,
  generateChallengeId,
  generateNonceHex,
  isDefiniteDomainProofFailure,
  isReservedOrConfusable,
  verifyDomainWellKnownProof,
  type AdminAction,
  type DomainProofFetch,
  type DomainProofResult,
} from "./crypto.js";

export function notFoundError(): HttpError {
  return new HttpError(404, ErrorCode.NOT_FOUND, "not found");
}

function unauthorized(message = "app authentication failed"): HttpError {
  return new HttpError(401, ErrorCode.UNAUTHORIZED, message);
}

type AppRow = typeof apps.$inferSelect;

export function rowToApp(row: AppRow): App {
  return {
    appId: row.appId,
    name: row.name,
    account: row.account,
    domains: row.domains,
    capabilities: row.capabilities as AppCapability[],
    embedOrigins: row.embedOrigins,
    status: row.status as AppStatus,
    registration: {
      text: row.registrationText,
      walletSignature: row.walletSignature,
      walletKeyType: row.walletKeyType as "ed25519" | "ecdsa",
      walletPublicKeyHex: row.walletPublicKeyHex,
    },
    revision: row.revision,
    approvedAt: row.approvedAt ? formatUtcSecond(row.approvedAt) : null,
    domainsVerifiedAt: row.lastVerifiedAt ? formatUtcSecond(row.lastVerifiedAt) : null,
  };
}

export function isMessagingAdmin(config: ApiConfig, account: string): boolean {
  return config.messagingAdminAccounts.includes(account);
}

export async function fetchAccountKeyOrUnavailable(runtime: ApiRuntime, account: string) {
  try {
    return await runtime.relay.getAccountKey(account);
  } catch {
    throw new HttpError(503, ErrorCode.UNAVAILABLE, "mirror node unavailable");
  }
}

async function approvedSkeletons(db: Database): Promise<string[]> {
  const rows = await db.select({ s: apps.nameSkeleton }).from(apps).where(eq(apps.status, "approved"));
  return rows.map((r) => r.s);
}

export async function createRegistryChallenge(
  db: Database,
  config: ApiConfig,
  input: { account: string; name: string; domains: string[] },
  now = new Date(),
) {
  if (isReservedOrConfusable(input.name, await approvedSkeletons(db))) {
    throw new HttpError(409, ErrorCode.CONFLICT, "app name is reserved or too similar to an existing app");
  }
  const live = await db
    .select({ appId: apps.appId })
    .from(apps)
    .where(and(eq(apps.account, input.account), inArray(apps.status, ["pending", "approved"])))
    .limit(1);
  if (live.length > 0) throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");

  const appId = generateAppId();
  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + APP_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcMillis(expiresAtDate);
  const domains = [...input.domains].sort();
  const text = buildAppRegistrationText({
    domain: config.walletSigninDomain,
    appId,
    account: input.account,
    name: input.name,
    domains,
    nonce,
    expiresAt,
  });
  await db.insert(appChallenges).values({
    challengeId,
    kind: "register",
    appId,
    account: input.account,
    payload: { appId, account: input.account, name: input.name, domains, nonce, expiresAt },
    text,
    expiresAt: expiresAtDate,
  });
  return { challengeId, appId, text, expiresAt };
}

type RegisterPayload = {
  appId: string;
  account: string;
  name: string;
  domains: string[];
  nonce: string;
  expiresAt: string;
};

export async function registerApp(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  input: { challengeId: string; walletSignature: string },
  now = new Date(),
): Promise<App> {
  const rows = await db
    .select()
    .from(appChallenges)
    .where(and(eq(appChallenges.challengeId, input.challengeId), eq(appChallenges.kind, "register")))
    .limit(1);
  const challenge = rows[0];
  if (!challenge || challenge.consumedAt !== null || challenge.expiresAt <= now) throw unauthorized();
  const payload = challenge.payload as RegisterPayload;
  const rebuilt = buildAppRegistrationText({
    domain: config.walletSigninDomain,
    appId: payload.appId,
    account: payload.account,
    name: payload.name,
    domains: payload.domains,
    nonce: payload.nonce,
    expiresAt: payload.expiresAt,
  });
  if (rebuilt !== challenge.text) throw unauthorized();

  const accountKey = await fetchAccountKeyOrUnavailable(runtime, payload.account);
  if (
    accountKey.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({ text: challenge.text, signatureB64url: input.walletSignature, key: accountKey })
  ) {
    throw unauthorized();
  }
  const walletKeyType = accountKey.type === "ED25519" ? "ed25519" : "ecdsa";

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const consumed = await txDb
      .update(appChallenges)
      .set({ consumedAt: now })
      .where(and(eq(appChallenges.challengeId, input.challengeId), isNull(appChallenges.consumedAt)))
      .returning({ id: appChallenges.challengeId });
    if (consumed.length === 0) throw unauthorized();

    if (isReservedOrConfusable(payload.name, await approvedSkeletons(txDb))) {
      throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");
    }
    try {
      const inserted = await txDb
        .insert(apps)
        .values({
          appId: payload.appId,
          account: payload.account,
          name: payload.name,
          nameSkeleton: confusableSkeleton(payload.name),
          domains: payload.domains,
          capabilities: [],
          embedOrigins: [],
          status: "pending",
          registrationText: challenge.text,
          walletSignature: input.walletSignature,
          walletKeyType,
          walletPublicKeyHex: accountKey.keyHex,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await txDb.insert(appAudit).values({
        appId: payload.appId,
        actorAccount: payload.account,
        actorDeviceId: null,
        action: "register",
        revision: 1,
        detail: { domains: payload.domains },
        createdAt: now,
      });
      return rowToApp(inserted[0]!);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;
      if (code === "23505") throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");
      throw err;
    }
  });
}

export async function getPublicApp(db: Database, appId: string) {
  if (!/^dapp_[0-9a-f]{32}$/.test(appId)) throw notFoundError();
  const rows = await db
    .select()
    .from(apps)
    .where(and(eq(apps.appId, appId), eq(apps.status, "approved")))
    .limit(1);
  const row = rows[0];
  if (!row) throw notFoundError();
  const approvals = await db
    .select()
    .from(appAdminAudit)
    .where(and(eq(appAdminAudit.appId, appId), inArray(appAdminAudit.action, ["approve", "reapprove"])))
    .orderBy(desc(appAdminAudit.id))
    .limit(1);
  const approval = approvals[0];
  if (!approval?.approvalText || !approval.approvalSignature) throw notFoundError();
  return {
    ...rowToApp(row),
    approval: {
      adminAccount: approval.actorAccount,
      text: approval.approvalText,
      walletSignature: approval.approvalSignature,
      revision: approval.revision - 1,
      capabilities: (approval.capabilities ?? []) as AppCapability[],
    },
  };
}

function decodeCursor(cursor: string | undefined): string | null {
  if (!cursor) return null;
  const raw = decodeBase64Url(cursor);
  if (!raw) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
  return Buffer.from(raw).toString("utf8");
}

export async function listAdminApps(db: Database, query: { status?: AppStatus; cursor?: string; limit: number }) {
  const conds = [];
  if (query.status) conds.push(eq(apps.status, query.status));
  const cursor = decodeCursor(query.cursor);
  if (cursor !== null) {
    const parsed = Date.parse(cursor);
    if (!Number.isFinite(parsed)) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    conds.push(lt(apps.createdAt, new Date(parsed)));
  }
  const rows = await db
    .select()
    .from(apps)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(apps.createdAt))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeBase64Url(Buffer.from(page[page.length - 1]!.createdAt.toISOString(), "utf8"))
      : null;
  return { apps: page.map(rowToApp), nextCursor };
}

export async function listOwnerApps(db: Database, account: string) {
  const rows = await db.select().from(apps).where(eq(apps.account, account)).orderBy(desc(apps.createdAt));
  return { apps: rows.map(rowToApp) };
}

export async function createAdminChallenge(
  db: Database,
  config: ApiConfig,
  adminAccount: string,
  input: { action: AdminAction; appId: string; revision: number; capabilities?: string[] },
  now = new Date(),
) {
  const target = await db.select().from(apps).where(eq(apps.appId, input.appId)).limit(1);
  if (!target[0]) throw notFoundError();
  if (target[0].revision !== input.revision) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");

  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + APP_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcMillis(expiresAtDate);
  const capabilities = input.action === "approve" ? [...(input.capabilities ?? [])].sort() : [];
  if (input.action === "approve" && capabilities.length === 0) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "approve requires at least one capability");
  }
  const text = buildAppAdminText({
    domain: config.walletSigninDomain,
    action: input.action,
    appId: input.appId,
    revision: input.revision,
    capabilities,
    nonce,
    expiresAt,
  });
  await db.insert(appChallenges).values({
    challengeId,
    kind: "admin_action",
    appId: input.appId,
    account: adminAccount,
    payload: { action: input.action, appId: input.appId, revision: input.revision, capabilities, nonce, expiresAt },
    text,
    expiresAt: expiresAtDate,
  });
  return { challengeId, text, expiresAt };
}

type AdminPayload = {
  action: string;
  appId: string;
  revision: number;
  capabilities: string[];
  nonce: string;
  expiresAt: string;
};

async function consumeAdminChallenge(
  txDb: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  input: {
    adminAccount: string;
    action: AdminAction;
    appId: string;
    revision: number;
    challengeId: string;
    walletSignature: string;
  },
  now: Date,
): Promise<{ text: string; capabilities: string[] }> {
  const rows = await txDb
    .select()
    .from(appChallenges)
    .where(
      and(
        eq(appChallenges.challengeId, input.challengeId),
        eq(appChallenges.kind, "admin_action"),
        eq(appChallenges.account, input.adminAccount),
      ),
    )
    .limit(1);
  const ch = rows[0];
  const fail = () => unauthorized("admin wallet signature failed");
  if (!ch || ch.consumedAt !== null || ch.expiresAt <= now) throw fail();
  const payload = ch.payload as AdminPayload;
  if (payload.action !== input.action || payload.appId !== input.appId || payload.revision !== input.revision) {
    throw fail();
  }
  const rebuilt = buildAppAdminText({
    domain: config.walletSigninDomain,
    action: input.action,
    appId: input.appId,
    revision: input.revision,
    capabilities: payload.capabilities,
    nonce: payload.nonce,
    expiresAt: payload.expiresAt,
  });
  if (rebuilt !== ch.text) throw fail();
  const adminKey = await fetchAccountKeyOrUnavailable(runtime, input.adminAccount);
  if (
    adminKey.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({ text: ch.text, signatureB64url: input.walletSignature, key: adminKey })
  ) {
    throw fail();
  }
  const consumed = await txDb
    .update(appChallenges)
    .set({ consumedAt: now })
    .where(and(eq(appChallenges.challengeId, input.challengeId), isNull(appChallenges.consumedAt)))
    .returning({ id: appChallenges.challengeId });
  if (consumed.length === 0) throw fail();
  return { text: ch.text, capabilities: payload.capabilities };
}

export async function revokeAppKeys(db: Database, appId: string, now: Date): Promise<number> {
  const revoked = await db
    .update(appApiKeys)
    .set({ revokedAt: now })
    .where(and(eq(appApiKeys.appId, appId), isNull(appApiKeys.revokedAt)))
    .returning({ keyId: appApiKeys.keyId });
  return revoked.length;
}

type Actor = { account: string; deviceId: string };
type AdminWrite = { revision: number; challengeId: string; walletSignature: string; auditNote?: string };
type AdminApproveWrite = AdminWrite & { capabilities: string[] };

export function appClaimConflict(err: unknown): HttpError | null {
  const e = err as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } };
  const info = e?.code ? e : e?.cause;
  if (
    info?.code === "23505" &&
    (info.constraint_name === "app_approved_domains_active_uidx" ||
      info.constraint_name === "app_approved_embed_origins_active_uidx")
  ) {
    return new HttpError(409, ErrorCode.CONFLICT, "domain or embed origin is already claimed by another approved app");
  }
  return null;
}

export async function checkDomainProofs(
  app: AppRow,
  fetchImpl: DomainProofFetch,
): Promise<DomainProofResult[]> {
  const proofs: DomainProofResult[] = [];
  for (const domain of app.domains) {
    proofs.push(await verifyDomainWellKnownProof(domain, app.appId, app.account, fetchImpl));
  }
  return proofs;
}

function originHost(origin: string): string {
  return new URL(origin).hostname.toLowerCase();
}


async function rejectConsumedAdminChallenge(db: Database, challengeId: string): Promise<void> {
  const rows = await db
    .select({ consumedAt: appChallenges.consumedAt })
    .from(appChallenges)
    .where(and(eq(appChallenges.challengeId, challengeId), eq(appChallenges.kind, "admin_action")))
    .limit(1);
  if (rows[0]?.consumedAt) throw new HttpError(401, ErrorCode.UNAUTHORIZED, "admin wallet signature failed");
}

export async function approveApp(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  actor: Actor,
  appId: string,
  input: AdminApproveWrite,
  fetchImpl: DomainProofFetch = secureDomainProofFetch,
  now = new Date(),
): Promise<App> {
  if (!input.capabilities || input.capabilities.length === 0) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "approve requires at least one capability");
  }
  const approvedCapabilities = [...input.capabilities].sort();
  await rejectConsumedAdminChallenge(db, input.challengeId);
  const existing = (await db.select().from(apps).where(eq(apps.appId, appId)).limit(1))[0];
  if (!existing) throw notFoundError();
  if (existing.revision !== input.revision) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
  if (existing.status !== "pending" && existing.status !== "suspended") {
    throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");
  }

  const proofs = await checkDomainProofs(existing, fetchImpl);
  if (proofs.some((p) => !p.ok)) throw new HttpError(409, ErrorCode.CONFLICT, "domain well-known proof failed");
  if (existing.embedOrigins.some((o) => !existing.domains.includes(originHost(o)))) {
    throw new HttpError(409, ErrorCode.CONFLICT, "embed origin host is not a verified domain");
  }

  const ownerKey = await fetchAccountKeyOrUnavailable(runtime, existing.account);
  if (
    ownerKey.type === "UNSUPPORTED" ||
    (ownerKey.type === "ED25519" ? "ed25519" : "ecdsa") !== existing.walletKeyType ||
    ownerKey.keyHex !== existing.walletPublicKeyHex
  ) {
    throw new HttpError(409, ErrorCode.CONFLICT, "app account wallet key no longer matches registration");
  }
  if (isReservedOrConfusable(existing.name, (await approvedSkeletons(db)).filter((s) => s !== existing.nameSkeleton))) {
    throw new HttpError(409, ErrorCode.CONFLICT, "app name is reserved or too similar to an existing app");
  }
  const auditAction = existing.status === "suspended" ? "reapprove" : "approve";

  try {
  return await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const signed = await consumeAdminChallenge(
      txDb,
      runtime,
      config,
      { adminAccount: actor.account, action: "approve", appId, revision: input.revision, challengeId: input.challengeId, walletSignature: input.walletSignature },
      now,
    );
    if (signed.capabilities.join(",") !== approvedCapabilities.join(",")) {
      throw unauthorized("admin wallet signature failed");
    }
    const updated = await txDb
      .update(apps)
      .set({
        status: "approved",
        capabilities: approvedCapabilities,
        revision: existing.revision + 1,
        approvedAt: now,
        lastVerifiedAt: now,
        domainCheckFailures: 0,
        updatedAt: now,
      })
      .where(and(eq(apps.appId, appId), eq(apps.revision, input.revision), inArray(apps.status, ["pending", "suspended"])))
      .returning();
    if (!updated[0]) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    await txDb.insert(appAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action: auditAction,
      appId,
      revision: updated[0].revision,
      proofResult: { domains: proofs },
      capabilities: approvedCapabilities,
      approvalText: signed.text,
      approvalSignature: input.walletSignature,
      note: input.auditNote ?? null,
      createdAt: now,
    });
    return rowToApp(updated[0]);
  });
  } catch (err) {
    throw appClaimConflict(err) ?? err;
  }
}

async function adminTransition(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  actor: Actor,
  appId: string,
  action: "reject" | "suspend",
  input: AdminWrite,
  now: Date,
): Promise<App> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await rejectConsumedAdminChallenge(txDb, input.challengeId);
    const existing = (await txDb.select().from(apps).where(eq(apps.appId, appId)).limit(1))[0];
    if (!existing) throw notFoundError();
    const allowed = action === "reject" ? existing.status === "pending" : existing.status === "approved";
    if (existing.revision !== input.revision || !allowed) {
      throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");
    }
    await consumeAdminChallenge(
      txDb,
      runtime,
      config,
      { adminAccount: actor.account, action, appId, revision: input.revision, challengeId: input.challengeId, walletSignature: input.walletSignature },
      now,
    );
    const updated = await txDb
      .update(apps)
      .set({ status: action === "reject" ? "rejected" : "suspended", revision: existing.revision + 1, updatedAt: now })
      .where(and(eq(apps.appId, appId), eq(apps.revision, input.revision)))
      .returning();
    if (!updated[0]) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    if (action === "suspend") await revokeAppKeys(txDb, appId, now);
    await txDb.insert(appAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action,
      appId,
      revision: updated[0].revision,
      note: input.auditNote ?? null,
      createdAt: now,
    });
    return rowToApp(updated[0]);
  });
}

export function rejectApp(db: Database, runtime: ApiRuntime, config: ApiConfig, actor: Actor, appId: string, input: AdminWrite, now = new Date()) {
  return adminTransition(db, runtime, config, actor, appId, "reject", input, now);
}

export function suspendApp(db: Database, runtime: ApiRuntime, config: ApiConfig, actor: Actor, appId: string, input: AdminWrite, now = new Date()) {
  return adminTransition(db, runtime, config, actor, appId, "suspend", input, now);
}

export async function listAdminAudit(db: Database, query: { cursor?: string; limit: number }) {
  let cursorId: number | null = null;
  const cursor = decodeCursor(query.cursor);
  if (cursor !== null) {
    const parsed = Number(cursor);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    cursorId = parsed;
  }
  const rows = await db
    .select()
    .from(appAdminAudit)
    .where(cursorId !== null ? sql`${appAdminAudit.id} < ${cursorId}` : undefined)
    .orderBy(desc(appAdminAudit.id))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0 ? encodeBase64Url(Buffer.from(String(page[page.length - 1]!.id), "utf8")) : null;
  return {
    entries: page.map((r) => ({
      id: r.id,
      actorAccount: r.actorAccount,
      actorDevice: r.actorDeviceId,
      action: r.action,
      appId: r.appId,
      revision: r.revision,
      ...(r.proofResult !== null && r.proofResult !== undefined ? { domainProof: r.proofResult } : {}),
      ...(r.capabilities !== null ? { capabilities: r.capabilities as AppCapability[] } : {}),
      ...(r.note !== null ? { auditNote: r.note } : {}),
      createdAt: formatUtcSecond(r.createdAt),
    })),
    nextCursor,
  };
}

export async function reverifyApprovedApps(
  db: Database,
  runtime: ApiRuntime,
  fetchImpl: DomainProofFetch = secureDomainProofFetch,
  now = new Date(),
): Promise<{ checked: number; suspended: string[] }> {
  const approved = await db.select().from(apps).where(eq(apps.status, "approved"));
  const suspended: string[] = [];
  for (const app of approved) {
    let keyMismatch = false;
    try {
      const key = await runtime.relay.getAccountKey(app.account);
      if (
        key.type === "UNSUPPORTED" ||
        (key.type === "ED25519" ? "ed25519" : "ecdsa") !== app.walletKeyType ||
        key.keyHex !== app.walletPublicKeyHex
      ) {
        keyMismatch = true;
      }
    } catch {
      continue;
    }
    const proofs = await checkDomainProofs(app, fetchImpl);
    const sameVersion = and(eq(apps.appId, app.appId), eq(apps.status, "approved"), eq(apps.revision, app.revision));
    const domainFailed = proofs.some((p) => !p.ok);
    if (!keyMismatch && !domainFailed) {
      await db.update(apps).set({ lastVerifiedAt: now, domainCheckFailures: 0 }).where(sameVersion);
      continue;
    }
    const definite = keyMismatch || proofs.some(isDefiniteDomainProofFailure);
    const failures = domainFailed ? app.domainCheckFailures + 1 : 0;
    if (!definite && failures < 3) {
      await db.update(apps).set({ domainCheckFailures: sql`${apps.domainCheckFailures} + 1` }).where(sameVersion);
      continue;
    }
    const reason = keyMismatch ? "wallet_key_changed" : "domain_proof_failed";
    await db.transaction(async (tx) => {
      const txDb = tx as unknown as Database;
      const updated = await txDb
        .update(apps)
        .set({ status: "suspended", revision: app.revision + 1, domainCheckFailures: failures, updatedAt: now })
        .where(sameVersion)
        .returning({ revision: apps.revision });
      if (!updated[0]) return;
      await revokeAppKeys(txDb, app.appId, now);
      await txDb.insert(appAdminAudit).values({
        actorAccount: "0.0.0",
        actorDeviceId: null,
        action: "auto_suspend",
        appId: app.appId,
        revision: updated[0].revision,
        proofResult: { reason, domains: proofs },
        note: reason,
        createdAt: now,
      });
      suspended.push(app.appId);
    });
  }
  return { checked: approved.length, suspended };
}

const REVERIFY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REVERIFY_LEASE_MS = 60 * 60 * 1000;

export class AppReverifyWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: Promise<void> | null = null;
  constructor(
    private readonly db: Database,
    private readonly runtime: ApiRuntime,
    private readonly fetchImpl: DomainProofFetch = secureDomainProofFetch,
    private readonly intervalMs = 15 * 60 * 1000,
  ) {}

  async runIfStale(now = new Date()): Promise<boolean> {
    const staleBefore = new Date(now.getTime() - REVERIFY_INTERVAL_MS);
    const leaseUntil = new Date(now.getTime() + REVERIFY_LEASE_MS);
    const claimed = await this.db
      .insert(appReverifyState)
      .values({ name: "daily", lastRunAt: null, leaseUntil })
      .onConflictDoUpdate({
        target: appReverifyState.name,
        set: { leaseUntil },
        setWhere: and(
          or(isNull(appReverifyState.lastRunAt), lt(appReverifyState.lastRunAt, staleBefore)),
          or(isNull(appReverifyState.leaseUntil), lt(appReverifyState.leaseUntil, now)),
        ),
      })
      .returning({ name: appReverifyState.name });
    if (claimed.length === 0) return false;
    try {
      await reverifyApprovedApps(this.db, this.runtime, this.fetchImpl, now);
      await this.db
        .update(appReverifyState)
        .set({ lastRunAt: now, leaseUntil: null })
        .where(eq(appReverifyState.name, "daily"));
    } catch (err) {
      await this.db
        .update(appReverifyState)
        .set({ leaseUntil: null })
        .where(eq(appReverifyState.name, "daily"))
        .catch(() => undefined);
      throw err;
    }
    return true;
  }

  private tick(): void {
    if (this.pending) return;
    this.pending = this.runIfStale()
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.pending = null;
      });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
    this.tick();
  }

  async idle(): Promise<void> {
    await this.pending;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stop();
    await this.idle();
  }
}
