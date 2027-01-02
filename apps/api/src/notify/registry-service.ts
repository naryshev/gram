import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { ErrorCode, type Dapp, type DappSenderClass, type DappStatus } from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import type { ApiConfig } from "../config.js";
import {
  isUsableEd25519Key,
  verifyStrictEd25519,
  verifyWalletSigninSignature,
} from "../crypto/wallet-signin.js";
import type { Database } from "../db/client.js";
import {
  notifyAdminAudit,
  notifyAdmins,
  notifyApiKeys,
  notifyChallenges,
  notifyDapps,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import {
  NOTIFY_CHALLENGE_TTL_MS,
  buildAdminActionText,
  buildDappRegistrationKeyProof,
  buildDappRegistrationText,
  confusableSkeleton,
  deriveSigningKeyId,
  formatUtcSecond,
  generateChallengeId,
  generateDappId,
  generateNonceHex,
  isReservedOrConfusable,
  verifyDomainWellKnownProof,
  type DomainProofFetch,
  type DomainProofResult,
} from "./crypto.js";

export function notFoundError(): HttpError {
  return new HttpError(404, ErrorCode.NOT_FOUND, "not found");
}

export function rowToDapp(row: typeof notifyDapps.$inferSelect): Dapp {
  return {
    dappId: row.dappId,
    name: row.name,
    account: row.account,
    domains: row.domains,
    status: row.status as DappStatus,
    senderClass: row.senderClass as DappSenderClass,
    signingKey: {
      keyId: row.signingKeyId,
      publicKey: row.signingPublicKey,
      alg: "Ed25519",
    },
    registration: {
      text: row.registrationText,
      walletSignature: row.walletSignature,
      walletKeyType: row.walletKeyType as "ed25519" | "ecdsa",
      walletPublicKeyHex: row.walletPublicKeyHex,
    },
    signingKeySignature: row.signingKeySignature,
    revision: row.revision,
    approvedAt: row.approvedAt ? formatUtcSecond(row.approvedAt) : null,
  };
}

export async function isNotifyAdmin(
  db: Database,
  config: ApiConfig,
  account: string,
): Promise<boolean> {
  if (config.notifyAdminAccounts.includes(account)) return true;
  const rows = await db
    .select({ account: notifyAdmins.account })
    .from(notifyAdmins)
    .where(eq(notifyAdmins.account, account))
    .limit(1);
  return rows.length > 0;
}

async function fetchAccountKeyOrUnavailable(runtime: ApiRuntime, account: string) {
  try {
    return await runtime.relay.getAccountKey(account);
  } catch {
    throw new HttpError(503, ErrorCode.UNAVAILABLE, "mirror node unavailable");
  }
}

export async function createRegistryChallenge(
  db: Database,
  config: ApiConfig,
  input: {
    account: string;
    name: string;
    domains: string[];
    signingPublicKey: string;
  },
  now = new Date(),
) {
  const signingPub = decodeBase64Url(input.signingPublicKey);
  if (!signingPub || !isUsableEd25519Key(signingPub)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid signingPublicKey");
  }

  // B1: confusable skeleton + reserved names check
  const approvedRows = await db
    .select({ nameSkeleton: notifyDapps.nameSkeleton })
    .from(notifyDapps)
    .where(eq(notifyDapps.status, "approved"));
  if (isReservedOrConfusable(input.name, approvedRows.map((r) => r.nameSkeleton))) {
    throw new HttpError(409, ErrorCode.CONFLICT, "dApp name is reserved or too similar to an existing dApp");
  }

  // B4: check if account already has a live (pending/approved) registration
  const existingLive = await db
    .select({ dappId: notifyDapps.dappId })
    .from(notifyDapps)
    .where(and(eq(notifyDapps.account, input.account), inArray(notifyDapps.status, ["pending", "approved"])))
    .limit(1);
  if (existingLive.length > 0) {
    throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");
  }

  const dappId = generateDappId();
  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcSecond(expiresAtDate);
  const sortedDomains = [...input.domains].sort();
  const text = buildDappRegistrationText({
    domain: config.walletSigninDomain,
    dappId,
    account: input.account,
    name: input.name,
    domains: sortedDomains,
    signingPublicKey: input.signingPublicKey,
    nonce,
    expiresAt,
  });

  await db.insert(notifyChallenges).values({
    challengeId,
    kind: "register",
    dappId,
    account: input.account,
    payload: {
      dappId,
      account: input.account,
      name: input.name,
      domains: sortedDomains,
      signingPublicKey: input.signingPublicKey,
    },
    text,
    expiresAt: expiresAtDate,
  });

  return { challengeId, dappId, text, expiresAt };
}

export async function registerDapp(
  db: Database,
  runtime: ApiRuntime,
  input: {
    challengeId: string;
    walletSignature: string;
    signingKeySignature: string;
  },
  now = new Date(),
): Promise<Dapp> {
  const challengeRows = await db
    .select()
    .from(notifyChallenges)
    .where(and(eq(notifyChallenges.challengeId, input.challengeId), eq(notifyChallenges.kind, "register")))
    .limit(1);
  const challenge = challengeRows[0];
  if (!challenge || challenge.consumedAt !== null || challenge.expiresAt <= now) {
    throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
  }

  const payload = challenge.payload as {
    dappId: string;
    account: string;
    name: string;
    domains: string[];
    signingPublicKey: string;
  };
  const signingPub = decodeBase64Url(payload.signingPublicKey);
  const popSig = decodeBase64Url(input.signingKeySignature);
  if (
    !signingPub ||
    !isUsableEd25519Key(signingPub) ||
    !popSig ||
    !verifyStrictEd25519(signingPub, buildDappRegistrationKeyProof(challenge.text), popSig)
  ) {
    throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
  }

  const accountKey = await fetchAccountKeyOrUnavailable(runtime, payload.account);
  if (accountKey.type === "UNSUPPORTED") {
    throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
  }
  if (
    !verifyWalletSigninSignature({
      text: challenge.text,
      signatureB64url: input.walletSignature,
      key: accountKey,
    })
  ) {
    throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
  }

  const walletKeyType = accountKey.type === "ED25519" ? "ed25519" : "ecdsa";
  const signingKeyId = deriveSigningKeyId(signingPub);
  const nameSkeleton = confusableSkeleton(payload.name);

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const consumed = await txDb
      .update(notifyChallenges)
      .set({ consumedAt: now })
      .where(
        and(
          eq(notifyChallenges.challengeId, input.challengeId),
          isNull(notifyChallenges.consumedAt),
        ),
      )
      .returning({ id: notifyChallenges.challengeId });
    if (consumed.length === 0) {
      throw new HttpError(401, ErrorCode.NOTIFY_DAPP_UNAUTHORIZED, "dApp authentication failed");
    }

    // Re-check B1 & B4 inside transaction
    const approvedRows = await txDb
      .select({ nameSkeleton: notifyDapps.nameSkeleton })
      .from(notifyDapps)
      .where(eq(notifyDapps.status, "approved"));
    if (isReservedOrConfusable(payload.name, approvedRows.map((r) => r.nameSkeleton))) {
      throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");
    }

    try {
      const inserted = await txDb
        .insert(notifyDapps)
        .values({
          dappId: payload.dappId,
          account: payload.account,
          name: payload.name,
          nameSkeleton,
          domains: payload.domains,
          status: "pending",
          senderClass: "standard",
          signingKeyId,
          signingPublicKey: payload.signingPublicKey,
          signingKeySignature: input.signingKeySignature,
          registrationText: challenge.text,
          walletSignature: input.walletSignature,
          walletKeyType,
          walletPublicKeyHex: accountKey.keyHex,
          revision: 1,
          approvedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return rowToDapp(inserted[0]!);
    } catch (err) {
      const code = (err as { code?: string; cause?: { code?: string } }).code ?? (err as { cause?: { code?: string } }).cause?.code;
      if (code === "23505") {
        throw new HttpError(409, ErrorCode.CONFLICT, "registration conflict");
      }
      throw err;
    }
  });
}

export async function getPublicDapp(db: Database, dappId: string): Promise<Dapp> {
  const rows = await db
    .select()
    .from(notifyDapps)
    .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.status, "approved")))
    .limit(1);
  if (!rows[0]) throw notFoundError();
  return rowToDapp(rows[0]);
}

export async function listAdminDapps(
  db: Database,
  query: { status?: DappStatus; cursor?: string; limit: number },
) {
  let cursorDate: Date | null = null;
  if (query.cursor) {
    const raw = decodeBase64Url(query.cursor);
    if (!raw) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    const parsed = Date.parse(Buffer.from(raw).toString("utf8"));
    if (!Number.isFinite(parsed)) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    cursorDate = new Date(parsed);
  }

  const conds = [];
  if (query.status) conds.push(eq(notifyDapps.status, query.status));
  if (cursorDate) conds.push(lt(notifyDapps.createdAt, cursorDate));

  const rows = await db
    .select()
    .from(notifyDapps)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(notifyDapps.createdAt))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeBase64Url(Buffer.from(page[page.length - 1]!.createdAt.toISOString(), "utf8"))
      : null;

  return { dapps: page.map(rowToDapp), nextCursor };
}

export type AdminAction = "approve" | "reject" | "suspend" | "setSenderClass";

export async function createAdminChallenge(
  db: Database,
  adminAccount: string,
  input: { action: AdminAction; dappId: string; revision: number },
  now = new Date(),
) {
  const target = await db
    .select({ dappId: notifyDapps.dappId, revision: notifyDapps.revision })
    .from(notifyDapps)
    .where(eq(notifyDapps.dappId, input.dappId))
    .limit(1);
  if (!target[0]) throw notFoundError();
  if (target[0].revision !== input.revision) {
    throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
  }

  const challengeId = generateChallengeId();
  const nonce = generateNonceHex();
  const expiresAtDate = new Date(now.getTime() + NOTIFY_CHALLENGE_TTL_MS);
  const expiresAt = formatUtcSecond(expiresAtDate);
  const text = buildAdminActionText({
    action: input.action,
    dappId: input.dappId,
    revision: input.revision,
    nonce,
    expiresAt,
  });

  await db.insert(notifyChallenges).values({
    challengeId,
    kind: "admin_action",
    dappId: input.dappId,
    account: adminAccount,
    payload: {
      action: input.action,
      dappId: input.dappId,
      revision: input.revision,
    },
    text,
    expiresAt: expiresAtDate,
  });

  return { challengeId, text, expiresAt };
}

async function verifyAndConsumeAdminChallenge(
  txDb: Database,
  runtime: ApiRuntime,
  input: {
    adminAccount: string;
    action: AdminAction;
    dappId: string;
    revision: number;
    challengeId: string;
    walletSignature: string;
  },
  now: Date,
): Promise<void> {
  const rows = await txDb
    .select()
    .from(notifyChallenges)
    .where(
      and(
        eq(notifyChallenges.challengeId, input.challengeId),
        eq(notifyChallenges.kind, "admin_action"),
        eq(notifyChallenges.account, input.adminAccount),
      ),
    )
    .limit(1);
  const ch = rows[0];
  if (!ch || ch.consumedAt !== null || ch.expiresAt <= now) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "admin wallet signature failed");
  }
  const payload = ch.payload as { action: string; dappId: string; revision: number };
  if (
    payload.action !== input.action ||
    payload.dappId !== input.dappId ||
    payload.revision !== input.revision
  ) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "admin wallet signature failed");
  }

  const adminKey = await fetchAccountKeyOrUnavailable(runtime, input.adminAccount);
  if (
    adminKey.type === "UNSUPPORTED" ||
    !verifyWalletSigninSignature({
      text: ch.text,
      signatureB64url: input.walletSignature,
      key: adminKey,
    })
  ) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "admin wallet signature failed");
  }

  const consumed = await txDb
    .update(notifyChallenges)
    .set({ consumedAt: now })
    .where(and(eq(notifyChallenges.challengeId, input.challengeId), isNull(notifyChallenges.consumedAt)))
    .returning({ id: notifyChallenges.challengeId });
  if (consumed.length === 0) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "admin wallet signature failed");
  }
}

export async function approveDapp(
  db: Database,
  runtime: ApiRuntime,
  actor: { account: string; deviceId: string },
  dappId: string,
  input: {
    revision: number;
    challengeId: string;
    walletSignature: string;
    senderClass?: DappSenderClass;
    auditNote?: string;
  },
  fetchImpl: DomainProofFetch = fetch,
  now = new Date(),
): Promise<Dapp> {
  const existingRows = await db
    .select()
    .from(notifyDapps)
    .where(eq(notifyDapps.dappId, dappId))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) throw notFoundError();
  if (existing.revision !== input.revision) {
    throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
  }
  if (existing.status !== "pending" && existing.status !== "suspended") {
    throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");
  }

  // B2/B3: Run domain well-known proof for every domain before approving/re-approving
  const proofs: DomainProofResult[] = [];
  for (const domain of existing.domains) {
    proofs.push(await verifyDomainWellKnownProof(domain, existing.dappId, existing.account, fetchImpl));
  }
  if (proofs.some((p) => !p.ok)) {
    throw new HttpError(409, ErrorCode.CONFLICT, "domain well-known proof failed");
  }

  // Verify owner account wallet key still matches registration
  const currentOwnerKey = await fetchAccountKeyOrUnavailable(runtime, existing.account);
  if (currentOwnerKey.type === "UNSUPPORTED") {
    throw new HttpError(409, ErrorCode.CONFLICT, "dApp account wallet key no longer matches registration");
  }
  const currentType = currentOwnerKey.type === "ED25519" ? "ed25519" : "ecdsa";
  if (currentType !== existing.walletKeyType || currentOwnerKey.keyHex !== existing.walletPublicKeyHex) {
    throw new HttpError(409, ErrorCode.CONFLICT, "dApp account wallet key no longer matches registration");
  }

  const nextSenderClass: DappSenderClass =
    input.senderClass ?? (existing.senderClass as DappSenderClass);
  const auditAction = existing.status === "suspended" ? "reapprove" : "approve";

  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await verifyAndConsumeAdminChallenge(
      txDb,
      runtime,
      {
        adminAccount: actor.account,
        action: "approve",
        dappId,
        revision: input.revision,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );

    const updated = await txDb
      .update(notifyDapps)
      .set({
        status: "approved",
        senderClass: nextSenderClass,
        revision: existing.revision + 1,
        approvedAt: now,
        lastVerifiedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(notifyDapps.dappId, dappId),
          eq(notifyDapps.revision, input.revision),
          inArray(notifyDapps.status, ["pending", "suspended"]),
        ),
      )
      .returning();
    if (!updated[0]) {
      throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    }

    await txDb.insert(notifyAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action: auditAction,
      dappId,
      revision: updated[0].revision,
      proofResult: { domains: proofs },
      senderClass: nextSenderClass,
      note: input.auditNote ?? null,
      createdAt: now,
    });

    return rowToDapp(updated[0]);
  });
}

export async function rejectDapp(
  db: Database,
  runtime: ApiRuntime,
  actor: { account: string; deviceId: string },
  dappId: string,
  input: {
    revision: number;
    challengeId: string;
    walletSignature: string;
    auditNote?: string;
  },
  now = new Date(),
): Promise<Dapp> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const rows = await txDb.select().from(notifyDapps).where(eq(notifyDapps.dappId, dappId)).limit(1);
    const existing = rows[0];
    if (!existing) throw notFoundError();
    if (existing.revision !== input.revision || existing.status !== "pending") {
      throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");
    }

    await verifyAndConsumeAdminChallenge(
      txDb,
      runtime,
      {
        adminAccount: actor.account,
        action: "reject",
        dappId,
        revision: input.revision,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );

    const updated = await txDb
      .update(notifyDapps)
      .set({
        status: "rejected",
        revision: existing.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.revision, input.revision)))
      .returning();
    if (!updated[0]) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");

    await txDb.insert(notifyAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action: "reject",
      dappId,
      revision: updated[0].revision,
      proofResult: null,
      senderClass: updated[0].senderClass,
      note: input.auditNote ?? null,
      createdAt: now,
    });

    return rowToDapp(updated[0]);
  });
}

export async function suspendDapp(
  db: Database,
  runtime: ApiRuntime,
  actor: { account: string; deviceId: string },
  dappId: string,
  input: {
    revision: number;
    challengeId: string;
    walletSignature: string;
    auditNote?: string;
  },
  now = new Date(),
): Promise<Dapp> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const rows = await txDb.select().from(notifyDapps).where(eq(notifyDapps.dappId, dappId)).limit(1);
    const existing = rows[0];
    if (!existing) throw notFoundError();
    if (existing.revision !== input.revision || existing.status !== "approved") {
      throw new HttpError(409, ErrorCode.CONFLICT, "invalid status transition");
    }

    await verifyAndConsumeAdminChallenge(
      txDb,
      runtime,
      {
        adminAccount: actor.account,
        action: "suspend",
        dappId,
        revision: input.revision,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );

    const updated = await txDb
      .update(notifyDapps)
      .set({
        status: "suspended",
        revision: existing.revision + 1,
        updatedAt: now,
      })
      .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.revision, input.revision)))
      .returning();
    if (!updated[0]) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");

    await txDb
      .update(notifyApiKeys)
      .set({ revokedAt: now })
      .where(and(eq(notifyApiKeys.dappId, dappId), isNull(notifyApiKeys.revokedAt)));

    await txDb.insert(notifyAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action: "suspend",
      dappId,
      revision: updated[0].revision,
      proofResult: null,
      senderClass: updated[0].senderClass,
      note: input.auditNote ?? null,
      createdAt: now,
    });

    return rowToDapp(updated[0]);
  });
}

export async function listAdminAudit(
  db: Database,
  query: { cursor?: string; limit: number },
) {
  let cursorId: number | null = null;
  if (query.cursor) {
    const raw = decodeBase64Url(query.cursor);
    if (!raw) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    const parsed = Number(Buffer.from(raw).toString("utf8"));
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid cursor");
    }
    cursorId = parsed;
  }

  const rows = await db
    .select()
    .from(notifyAdminAudit)
    .where(cursorId !== null ? sql`${notifyAdminAudit.id} < ${cursorId}` : undefined)
    .orderBy(desc(notifyAdminAudit.id))
    .limit(query.limit + 1);

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor =
    hasMore && page.length > 0
      ? encodeBase64Url(Buffer.from(String(page[page.length - 1]!.id), "utf8"))
      : null;

  return {
    entries: page.map((r) => ({
      id: r.id,
      actorAccount: r.actorAccount,
      actorDevice: r.actorDeviceId,
      action: r.action,
      dappId: r.dappId,
      revision: r.revision,
      ...(r.proofResult !== null && r.proofResult !== undefined ? { domainProof: r.proofResult } : {}),
      ...(r.senderClass !== null ? { senderClass: r.senderClass as DappSenderClass } : {}),
      ...(r.note !== null ? { auditNote: r.note } : {}),
      createdAt: formatUtcSecond(r.createdAt),
    })),
    nextCursor,
  };
}

/**
 * B3 + wallet key rotation: Daily re-check of all approved dApps.
 * Any domain well-known proof mismatch OR rotated Mirror Node account key suspends
 * the dApp, revokes its API keys, and appends an audit row.
 */
export async function reverifyApprovedDapps(
  db: Database,
  runtime: ApiRuntime,
  fetchImpl: DomainProofFetch = fetch,
  now = new Date(),
): Promise<{ checked: number; suspended: string[] }> {
  const approved = await db
    .select()
    .from(notifyDapps)
    .where(eq(notifyDapps.status, "approved"));

  const suspended: string[] = [];
  for (const dapp of approved) {
    let keyMismatch = false;
    try {
      const key = await runtime.relay.getAccountKey(dapp.account);
      if (key.type === "UNSUPPORTED") {
        keyMismatch = true;
      } else {
        const currentType = key.type === "ED25519" ? "ed25519" : "ecdsa";
        if (currentType !== dapp.walletKeyType || key.keyHex !== dapp.walletPublicKeyHex) {
          keyMismatch = true;
        }
      }

    } catch {
      // Transient mirror outage: do not suspend on network blip
      continue;
    }

    const proofs: DomainProofResult[] = [];
    for (const domain of dapp.domains) {
      proofs.push(await verifyDomainWellKnownProof(domain, dapp.dappId, dapp.account, fetchImpl));
    }
    const domainFailed = proofs.some((p) => !p.ok);

    if (keyMismatch || domainFailed) {
      const reason = keyMismatch ? "wallet_key_changed" : "domain_proof_failed";
      await db.transaction(async (tx) => {
        const txDb = tx as unknown as Database;
        const updated = await txDb
          .update(notifyDapps)
          .set({
            status: "suspended",
            revision: dapp.revision + 1,
            updatedAt: now,
          })
          .where(and(eq(notifyDapps.dappId, dapp.dappId), eq(notifyDapps.status, "approved")))
          .returning({ revision: notifyDapps.revision });
        if (!updated[0]) return;
        await txDb
          .update(notifyApiKeys)
          .set({ revokedAt: now })
          .where(and(eq(notifyApiKeys.dappId, dapp.dappId), isNull(notifyApiKeys.revokedAt)));
        await txDb.insert(notifyAdminAudit).values({
          actorAccount: "0.0.0",
          actorDeviceId: null,
          action: "auto_suspend",
          dappId: dapp.dappId,
          revision: updated[0].revision,
          proofResult: { reason, domains: proofs },
          senderClass: dapp.senderClass,
          note: reason,
          createdAt: now,
        });
      });
      suspended.push(dapp.dappId);
    } else {
      await db
        .update(notifyDapps)
        .set({ lastVerifiedAt: now })
        .where(eq(notifyDapps.dappId, dapp.dappId));
    }
  }
  return { checked: approved.length, suspended };
}

export async function setDappSenderClass(
  db: Database,
  runtime: ApiRuntime,
  actor: { account: string; deviceId: string },
  dappId: string,
  input: {
    revision: number;
    challengeId: string;
    walletSignature: string;
    senderClass: DappSenderClass;
    auditNote?: string;
  },
  now = new Date(),
): Promise<Dapp> {
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    const rows = await txDb.select().from(notifyDapps).where(eq(notifyDapps.dappId, dappId)).limit(1);
    const existing = rows[0];
    if (!existing) throw notFoundError();
    if (existing.revision !== input.revision) {
      throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");
    }

    await verifyAndConsumeAdminChallenge(
      txDb,
      runtime,
      {
        adminAccount: actor.account,
        action: "setSenderClass",
        dappId,
        revision: input.revision,
        challengeId: input.challengeId,
        walletSignature: input.walletSignature,
      },
      now,
    );

    const updated = await txDb
      .update(notifyDapps)
      .set({ senderClass: input.senderClass, updatedAt: now })
      .where(and(eq(notifyDapps.dappId, dappId), eq(notifyDapps.revision, input.revision)))
      .returning();
    if (!updated[0]) throw new HttpError(409, ErrorCode.CONFLICT, "revision conflict");

    await txDb.insert(notifyAdminAudit).values({
      actorAccount: actor.account,
      actorDeviceId: actor.deviceId,
      action: "setSenderClass",
      dappId,
      revision: updated[0].revision,
      proofResult: null,
      senderClass: input.senderClass,
      note: input.auditNote ?? null,
      createdAt: now,
    });

    return rowToDapp(updated[0]);
  });
}
