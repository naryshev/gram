import { and, asc, eq, sql , inArray } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import {
  EnvelopeKind,
  MAX_DEVICES_PER_ACCOUNT,
  MAX_ENVELOPE_BYTES,
  buildBindingText,
  decodeBase64Url,
  decodeEnvelope,
  decodeKeyBindingBody,
  decodeKeyRevokeBody,
  deriveDeviceId,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  parseBindingAny,
  parseBindingText,
  parseRevocationAny,
} from "@gram/protocol";
import { isUsableEd25519Key, verifyStrictEd25519 } from "../crypto/ed25519.js";
import type { Database } from "../db/client.js";
import { accounts, devicePrepares, devices, keyPackages } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { deviceIdFromPk } from "../auth/crypto.js";
import { assertRevocationPolicy } from "./revocation-policy.js";
import { revokeDeviceTokens } from "../auth/service.js";
import { persistSubmit } from "../relay/cache.js";
import type { ApiRuntime } from "../runtime.js";
import { isUsableWalletEd25519Key, keyTypeFromMirror, verifyWalletSignature } from "../crypto/wallet.js";
import type { WsHub } from "../ws/hub.js";
import {
  resolveDeviceLabel,
  type DeviceLabelHeaders,
} from "./device-label.js";


const INSTALLATION_ID = /^[A-Za-z0-9_-]{16,80}$/;

/** Installation ids are client-generated, not secret, and never used for auth. */
export function normalizeInstallationId(raw: unknown): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && INSTALLATION_ID.test(value) ? value : null;
}

async function replaceableDevice(
  db: Database,
  account: string,
  installationId: string | null,
  exceptDeviceId?: string,
) {
  if (!installationId) return null;
  const rows = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.installationId, installationId)));
  return (
    rows.find(
      (row) => row.status === "active" && (!exceptDeviceId || row.deviceId !== exceptDeviceId),
    ) ?? null
  );
}

const PREPARE_TTL_MS = 30 * 60 * 1000;
const BINDING_SKEW_MS = 5 * 60 * 1000;

function hexFromPk(devicePk: string): string {
  const raw = decodeBase64Url(devicePk);
  if (!raw || raw.length !== 32) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "devicePk must decode to 32 bytes");
  }
  if (!isUsableEd25519Key(raw)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "devicePk is not a valid Ed25519 signing key");
  }
  return Buffer.from(raw).toString("hex");
}

function isoNow(date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function randomBindingNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

async function activeDeviceCount(db: Database, account: string): Promise<number> {
  const rows = await db
    .select()
    .from(devices)
    .where(eq(devices.account, account))
    .orderBy(asc(devices.linkedSeq), asc(devices.deviceId));
  return rows.filter((row) => row.status === "active").length;
}

export async function prepareDevice(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  devicePk: string,
  labelInput?: { deviceLabel?: string | null; headers?: DeviceLabelHeaders },
  installationId: string | null = null,
  declareReplace = false,
) {
  // Reject unusable device keys before any relay lookup or topic creation.
  hexFromPk(devicePk);
  const key = await runtime.relay.getAccountKey(account);
  if (
    key.type === "UNSUPPORTED" ||
    (key.type === "ED25519" && !isUsableWalletEd25519Key(key.keyHex))
  ) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "account key is missing or unsupported");
  }
  const existingPk = await db.select().from(devices).where(eq(devices.devicePk, devicePk)).limit(1);
  if (existingPk[0]) {
    throw new HttpError(409, ErrorCode.CONFLICT, "device signing key is already bound");
  }
  // R2-C1: at the cap, prepare proceeds only when the request declares a replacement AND
  // this installation still has an active device. Prepare stays advisory: register verifies
  // the signed replacement and enforces the cap inside the locked transaction.
  if ((await activeDeviceCount(db, account)) >= MAX_DEVICES_PER_ACCOUNT) {
    const replaceable =
      declareReplace && installationId ? await replaceableDevice(db, account, installationId) : null;
    if (!replaceable) {
      throw new HttpError(409, ErrorCode.DEVICE_LIMIT_REACHED, "account already has 5 active devices");
    }
  }
  const deviceId = deviceIdFromPk(devicePk);
  const prior = await db
    .select()
    .from(devicePrepares)
    .where(and(eq(devicePrepares.account, account), eq(devicePrepares.devicePk, devicePk)))
    .limit(1);
  let inboxTopic = prior[0]?.inboxTopic;
  if (!inboxTopic || inboxTopic === "0.0.0") {
    inboxTopic = await runtime.relay.createTopic({
      memo: "gram/1 inbox",
      submitKey: true,
      adminKey: true,
    });
  }
  const expiresAt = new Date(Date.now() + PREPARE_TTL_MS);
  const deviceLabel = resolveDeviceLabel({
    clientLabel: labelInput?.deviceLabel,
    headers: labelInput?.headers,
  });
  await db
    .insert(devicePrepares)
    .values({
      account,
      devicePk,
      deviceId,
      inboxTopic,
      deviceLabel,
      expiresAt,
      installationId,
    })
    .onConflictDoUpdate({
      target: [devicePrepares.account, devicePrepares.devicePk],
      set: {
        inboxTopic,
        expiresAt,
        deviceId,
        deviceLabel: sql`coalesce(${devicePrepares.deviceLabel}, excluded.device_label)`,
        installationId,
      },
    });
  const issuedAt = isoNow();
  const bindingExpires = isoNow(new Date(Date.now() + 180 * 24 * 60 * 60 * 1000));
  const template = buildBindingText({
    network: "mainnet",
    account,
    deviceId,
    deviceSigningKeyHex: hexFromPk(devicePk),
    inboxTopic,
    dirTopic: runtime.directoryTopic,
    issuedAt,
    expiresAt: bindingExpires,
    nonce: randomBindingNonce(),
  });
  return {
    inboxTopic,
    dirTopic: runtime.directoryTopic,
    network: "mainnet" as const,
    template,
  };
}

async function assertBindingPolicy(
  db: Database,
  runtime: ApiRuntime,
  text: string,
  consensusTimestamp?: string,
) {
  const parsed = parseBindingText(text);
  if (!parsed) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "binding text is invalid");
  if (parsed.network !== "mainnet") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "binding network must be mainnet");
  }
  if (parsed.dirTopic !== runtime.directoryTopic) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "dir-topic does not match this deployment");
  }
  const now = Date.now();
  const issued = Date.parse(parsed.issuedAt);
  const expires = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= now) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "binding is expired or has invalid timestamps");
  }
  if (issued > now + BINDING_SKEW_MS) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "issued-at is too far in the future");
  }
  if (consensusTimestamp) {
    const consensusMs = Number(consensusTimestamp.split(".")[0]) * 1000;
    if (issued > consensusMs + BINDING_SKEW_MS) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "issued-at is after consensus time");
    }
  }
  const raw = Buffer.from(parsed.deviceSigningKeyHex, "hex");
  if (!isUsableEd25519Key(raw)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "device signing key is not a valid Ed25519 key");
  }
  if (deriveDeviceId(raw) !== parsed.deviceId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "device-id does not match signing key");
  }
  const devicePk = encodeBase64Url(raw);
  const bound = await db.select().from(devices).where(eq(devices.devicePk, devicePk)).limit(1);
  if (bound[0] && (bound[0].account !== parsed.account || bound[0].deviceId !== parsed.deviceId)) {
    throw new HttpError(409, ErrorCode.CONFLICT, "device signing key is already bound to another identity");
  }
  if (bound[0]?.status === "revoked") {
    throw new HttpError(409, ErrorCode.CONFLICT, "revoked device keys cannot be rebound");
  }
  const same = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, parsed.deviceId)))
    .limit(1);
  if (same[0]?.status === "revoked") {
    throw new HttpError(409, ErrorCode.CONFLICT, "revoked device cannot be reactivated");
  }
  return { parsed, devicePk, same: same[0] ?? null };
}

type VerifiedReplacement = {
  deviceId: string;
  envelopeB64: string;
  bytes: Uint8Array;
};

/**
 * Verify a signed replacement KEY_REVOKE for the prior active device of the same
 * (account, installation). Does not submit anything.
 */
async function verifyReplacementRevoke(
  txDb: Database,
  runtime: ApiRuntime,
  accountKey: Awaited<ReturnType<ApiRuntime["relay"]["getAccountKey"]>>,
  account: string,
  previous: { deviceId: string },
  envelopeB64: string,
): Promise<VerifiedReplacement> {
  const revBytes = decodeBase64Url(envelopeB64);
  const revEnv = revBytes && revBytes.length <= MAX_ENVELOPE_BYTES ? decodeEnvelope(revBytes) : null;
  const revBody =
    revEnv && !revEnv.offchain && revEnv.kind === EnvelopeKind.KEY_REVOKE
      ? decodeKeyRevokeBody(revEnv.body)
      : null;
  const revParsed = revBody ? parseRevocationAny(revBody.text) : null;
  if (
    !revBytes ||
    !revBody ||
    !revParsed ||
    revParsed.network !== "mainnet" ||
    revParsed.dirTopic !== runtime.directoryTopic ||
    revParsed.account !== account ||
    revParsed.deviceId !== previous.deviceId
  ) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "replaceRevokeEnvelope does not match replaced device");
  }
  assertRevocationPolicy(runtime, revBody.by, revParsed);
  if (revBody.by === "wallet") {
    if (!verifyWalletSignature({ text: revBody.text, signatureMapB64url: revBody.sig, key: accountKey })) {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "wallet signature verification failed");
    }
  } else {
    const signer = await txDb
      .select()
      .from(devices)
      .where(and(eq(devices.account, account), eq(devices.deviceId, revBody.signerDeviceId)))
      .limit(1);
    const pk = signer[0]?.status === "active" ? decodeBase64Url(signer[0].devicePk) : null;
    const sig = decodeBase64Url(revBody.sig);
    if (!pk || !sig || sig.length !== 64 || !verifyStrictEd25519(pk, deviceRevokeSigningBytes(revBody.text), sig)) {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device revoke signature verification failed");
    }
  }
  return { deviceId: previous.deviceId, envelopeB64, bytes: revBytes };
}

export async function registerDevice(
  db: Database,
  runtime: ApiRuntime,
  input: {
    text: string;
    sig: string;
    keyType: "ed25519" | "ecdsa";
    deviceLabel?: string | null;
    headers?: DeviceLabelHeaders;
    replaceRevokeEnvelope?: string;
  },
) {
  const { parsed, devicePk, same } = await assertBindingPolicy(db, runtime, input.text);
  const prepare = await db
    .select()
    .from(devicePrepares)
    .where(and(eq(devicePrepares.account, parsed.account), eq(devicePrepares.devicePk, devicePk)))
    .limit(1);
  if (!prepare[0] || prepare[0].inboxTopic !== parsed.inboxTopic) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "device prepare is missing or inbox topic mismatch");
  }
  if (prepare[0].expiresAt.getTime() <= Date.now()) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "device prepare has expired");
  }
  const installationId = prepare[0].installationId ?? null;
  const accountKey = await runtime.relay.getAccountKey(parsed.account);
  const expectedType = keyTypeFromMirror(accountKey);
  if (!expectedType || expectedType !== input.keyType) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "keyType does not match the account key");
  }
  if (!verifyWalletSignature({ text: input.text, signatureMapB64url: input.sig, key: accountKey })) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "wallet signature verification failed");
  }
  const deviceLabel = resolveDeviceLabel({
    clientLabel: input.deviceLabel,
    storedLabel: prepare[0].deviceLabel,
    headers: input.headers,
  });
  const resolvedInboxTopic = parsed.inboxTopic;
  const body = encodeKeyBindingBody({ v: 1, kt: input.keyType, text: input.text, sig: input.sig });
  const envelope = encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.KEY_BINDING,
    offchain: false,
    body,
  });
  if (envelope.length > MAX_ENVELOPE_BYTES) {
    throw new HttpError(400, ErrorCode.PAYLOAD_TOO_LARGE, "KEY_BINDING must fit inline");
  }

  let replacedDeviceId: string | null = null;
  const result = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    // C1: Serialize device cap enforcement per account so concurrent registrations cannot exceed 5.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:device-cap:" + parsed.account}))`);

    const existing = await txDb
      .select()
      .from(devices)
      .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, parsed.deviceId)))
      .limit(1);
    if (existing[0]?.status === "active" && existing[0].linkedSeq && existing[0].linkedConsensusTs) {
      if (existing[0].bindingVersion === "binding-v2") {
        return {
          sequence: existing[0].linkedSeq,
          consensusTimestamp: existing[0].linkedConsensusTs,
          ...(existing[0].inboxTopic ? { inboxTopic: existing[0].inboxTopic } : {}),
        };
      }
      const existingIssued = existing[0].bindingText
        ? Date.parse(parseBindingAny(existing[0].bindingText)?.issuedAt ?? "")
        : Number.NaN;
      const incomingIssued = Date.parse(parsed.issuedAt);
      if (
        existing[0].bindingText === input.text ||
        (Number.isFinite(existingIssued) && incomingIssued <= existingIssued)
      ) {
        return {
          sequence: existing[0].linkedSeq,
          consensusTimestamp: existing[0].linkedConsensusTs,
          ...(existing[0].inboxTopic ? { inboxTopic: existing[0].inboxTopic } : {}),
        };
      }
    }

    // B2/R2-C1: verify (but do not yet publish) a signed replacement for the prior active
    // device of the same (account, installation_id).
    const previous = await replaceableDevice(txDb, parsed.account, installationId, parsed.deviceId);
    let replacement: VerifiedReplacement | null = null;
    if (previous && input.replaceRevokeEnvelope) {
      replacement = await verifyReplacementRevoke(
        txDb,
        runtime,
        accountKey,
        parsed.account,
        previous,
        input.replaceRevokeEnvelope,
      );
    }

    // Strict cap enforcement: a new device is allowed at the cap only with a verified replacement.
    const countNow = await activeDeviceCount(txDb, parsed.account);
    const replacing = replacement !== null;
    if (!same && countNow - (replacing ? 1 : 0) >= MAX_DEVICES_PER_ACCOUNT) {
      throw new HttpError(409, ErrorCode.DEVICE_LIMIT_REACHED, "account already has 5 active devices");
    }

    // N-R2-1: publish the binding BEFORE the replacement revoke. If the binding submit fails,
    // nothing was revoked on HCS. If the revoke submit then fails, the transaction rolls back
    // and the only ledger artifact is an orphan binding for a device the directory never
    // activates, which is harmless; the old device stays active everywhere.
    const submitted = await runtime.relay.submit(runtime.directoryTopic, envelope, { maxChunks: 6 });
    await persistSubmit(
      txDb,
      runtime.relay,
      runtime.directoryTopic,
      submitted.firstSeq,
      submitted.lastSeq,
    );

    if (replacement) {
      const revSubmitted = await runtime.relay.submit(runtime.directoryTopic, replacement.bytes, { maxChunks: 4 });
      await persistSubmit(txDb, runtime.relay, runtime.directoryTopic, revSubmitted.firstSeq, revSubmitted.lastSeq);
      await txDb
        .update(devices)
        .set({
          status: "revoked",
          revokedAt: new Date(),
          revokedSeq: revSubmitted.lastSeq,
          revokedConsensusTs: revSubmitted.consensusTimestamp,
          revokeEnvelope: replacement.envelopeB64,
        })
        .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, replacement.deviceId)));
      await revokeDeviceTokens(txDb, parsed.account, replacement.deviceId);
      await txDb
        .delete(keyPackages)
        .where(and(eq(keyPackages.account, parsed.account), eq(keyPackages.deviceId, replacement.deviceId)));
      replacedDeviceId = replacement.deviceId;
    }

    const now = new Date();
    await txDb.insert(accounts).values({ account: parsed.account, network: "mainnet" }).onConflictDoNothing();
    await txDb
      .insert(devices)
      .values({
        account: parsed.account,
        deviceId: parsed.deviceId,
        devicePk,
        inboxTopic: resolvedInboxTopic,
        status: "active",
        linkedSeq: submitted.lastSeq,
        bindingText: input.text,
        bindingSig: input.sig,
        bindingKeyType: input.keyType,
        linkedAt: now,
        lastSeenAt: now,
        expiresAt: new Date(parsed.expiresAt),
        linkedConsensusTs: submitted.consensusTimestamp,
        dirTopic: runtime.directoryTopic,
        deviceLabel,
        installationId,
      })
      .onConflictDoUpdate({
        target: [devices.account, devices.deviceId],
        set: {
          status: "active",
          linkedSeq: submitted.lastSeq,
          bindingText: input.text,
          bindingSig: input.sig,
          bindingKeyType: input.keyType,
          lastSeenAt: now,
          expiresAt: new Date(parsed.expiresAt),
          linkedConsensusTs: submitted.consensusTimestamp,
          inboxTopic: resolvedInboxTopic,
          deviceLabel,
          ...(installationId ? { installationId } : {}),
        },
      });
    return {
      sequence: submitted.lastSeq,
      consensusTimestamp: submitted.consensusTimestamp,
      inboxTopic: resolvedInboxTopic,
    };
  });

  if (replacedDeviceId) {
    runtime.hub.disconnectDevice(parsed.account, replacedDeviceId);
  }
  runtime.hub.publishDir({ type: "dir", account: parsed.account });
  return result;
}

export async function submitDirectoryEnvelope(
  db: Database,
  runtime: ApiRuntime,
  envelopeB64: string,
  caller: { account: string; deviceId: string; devicePk: string },
  labelInput?: { deviceLabel?: string | null; headers?: DeviceLabelHeaders },
) {
  const bytes = decodeBase64Url(envelopeB64);
  if (!bytes) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "envelope must be unpadded base64url");
  const envelope = decodeEnvelope(bytes);
  if (!envelope || envelope.offchain) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "directory envelopes are inline-only");
  }
  if (envelope.kind === EnvelopeKind.KEY_BINDING) {
    const body = decodeKeyBindingBody(envelope.body);
    if (!body) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "KEY_BINDING body is invalid");
    const parsed = parseBindingText(body.text);
    if (!parsed || parsed.account !== caller.account) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "cannot submit directory binding for another account");
    }
    return registerDevice(db, runtime, {
      text: body.text,
      sig: body.sig,
      keyType: body.kt,
      deviceLabel: labelInput?.deviceLabel,
      headers: labelInput?.headers,
    });
  }
  if (envelope.kind === EnvelopeKind.KEY_REVOKE) {
    return revokeDevice(db, runtime, envelopeB64, caller);
  }
  throw new HttpError(400, ErrorCode.INVALID_REQUEST, "directory accepts KEY_BINDING or KEY_REVOKE only");
}

export async function revokeDevice(
  db: Database,
  runtime: ApiRuntime,
  envelopeB64: string,
  caller: { account: string; deviceId: string; devicePk: string } | null,
) {
  const bytes = decodeBase64Url(envelopeB64);
  if (!bytes || bytes.length > MAX_ENVELOPE_BYTES) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "envelope is invalid or too large");
  }
  const envelope = decodeEnvelope(bytes);
  if (!envelope || envelope.offchain || envelope.kind !== EnvelopeKind.KEY_REVOKE) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "KEY_REVOKE must be an inline envelope");
  }
  const body = decodeKeyRevokeBody(envelope.body);
  if (!body) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "KEY_REVOKE body is invalid");
  const parsed = parseRevocationAny(body.text);
  if (!parsed) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "revocation text is invalid");
  assertRevocationPolicy(runtime, body.by, parsed);
  if (parsed.network !== "mainnet" || parsed.dirTopic !== runtime.directoryTopic) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "revocation network or dir-topic is invalid");
  }
  const sequence = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:device-cap:" + parsed.account}))`);
    const target = await txDb
      .select()
      .from(devices)
      .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, parsed.deviceId)))
      .limit(1);
    if (!target[0] || target[0].status !== "active") {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "device is not active");
    }
    if (caller && caller.account !== parsed.account) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "device revoke must come from the same account");
    }
    if (body.by === "wallet") {
      const accountKey = await runtime.relay.getAccountKey(parsed.account);
      if (!verifyWalletSignature({ text: body.text, signatureMapB64url: body.sig, key: accountKey })) {
        throw new HttpError(401, ErrorCode.UNAUTHORIZED, "wallet signature verification failed");
      }
    } else {
      const signer = await txDb
        .select()
        .from(devices)
        .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, body.signerDeviceId)))
        .limit(1);
      if (!signer[0] || signer[0].status !== "active") {
        throw new HttpError(401, ErrorCode.DEVICE_NOT_ACTIVE, "signer device is not active");
      }
      const pk = decodeBase64Url(signer[0].devicePk);
      const sig = decodeBase64Url(body.sig);
      if (!pk || !sig || sig.length !== 64) {
        throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device revoke signature is invalid");
      }
      const ok = verifyStrictEd25519(pk, deviceRevokeSigningBytes(body.text), sig);
      if (!ok) throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device revoke signature is invalid");
    }
    const submitted = await runtime.relay.submit(runtime.directoryTopic, bytes, { maxChunks: 6 });
    await persistSubmit(
      txDb,
      runtime.relay,
      runtime.directoryTopic,
      submitted.firstSeq,
      submitted.lastSeq,
    );
    await txDb
      .update(devices)
      .set({
        status: "revoked",
        revokedSeq: submitted.lastSeq,
        revokedAt: new Date(),
        revokeEnvelope: envelopeB64,
        revokedConsensusTs: submitted.consensusTimestamp,
      })
      .where(and(eq(devices.account, parsed.account), eq(devices.deviceId, parsed.deviceId)));
    await revokeDeviceTokens(txDb, parsed.account, parsed.deviceId);
    await txDb
      .delete(keyPackages)
      .where(and(eq(keyPackages.account, parsed.account), eq(keyPackages.deviceId, parsed.deviceId)));
    return submitted.lastSeq;
  });
  runtime.hub.disconnectDevice(parsed.account, parsed.deviceId);
  runtime.hub.publishDir({ type: "dir", account: parsed.account });
  return { sequence };
}

function formatDirectoryRows(
  rows: ReadonlyArray<typeof devices.$inferSelect>,
  runtime: ApiRuntime,
  includeDeviceLabel: boolean,
) {
  const inboxTopics: Record<string, string> = {};
  const list = [];
  for (const row of rows) {
    if (row.inboxTopic) inboxTopics[row.deviceId] = row.inboxTopic;
    if (!row.bindingText || !row.bindingSig || !row.bindingKeyType || !row.linkedSeq) continue;
    list.push({
      deviceId: row.deviceId,
      binding: {
        text: row.bindingText,
        sig: row.bindingSig,
        keyType: row.bindingKeyType as "ed25519" | "ecdsa",
      },
      hcs: {
        topicId: row.dirTopic ?? runtime.directoryTopic,
        sequence: row.linkedSeq,
        consensusTimestamp: row.linkedConsensusTs ?? "0.000000000",
      },
      status: row.status as "active" | "revoked",
      ...(row.status === "revoked" && row.revokeEnvelope && row.revokedSeq
        ? {
            revocation: {
              envelope: row.revokeEnvelope,
              hcs: {
                topicId: row.dirTopic ?? runtime.directoryTopic,
                sequence: row.revokedSeq,
                consensusTimestamp: row.revokedConsensusTs ?? "0.000000000",
              },
            },
          }
        : {}),
      deviceLabel: includeDeviceLabel ? (row.deviceLabel ?? null) : null,
    });
  }
  return { devices: list, inboxTopics };
}

export async function directoryForAccount(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  viewerAccount?: string | null,
) {
  const rows = await db.select().from(devices).where(eq(devices.account, account));
  return formatDirectoryRows(rows, runtime, viewerAccount === account);
}

/** Single-query batched directory lookup for /v1/directory and /v1/directory/batch. */
export async function directoriesForAccounts(
  db: Database,
  runtime: ApiRuntime,
  accounts: readonly string[],
  viewerAccount?: string | null,
) {
  const unique = [...new Set(accounts)];
  const rows =
    unique.length > 0
      ? await db.select().from(devices).where(inArray(devices.account, unique))
      : [];
  const byAccount = new Map<string, Array<typeof devices.$inferSelect>>();
  for (const row of rows) {
    const list = byAccount.get(row.account) ?? [];
    list.push(row);
    byAccount.set(row.account, list);
  }
  return accounts.map((account) => ({
    account,
    directory: formatDirectoryRows(byAccount.get(account) ?? [], runtime, viewerAccount === account),
  }));
}

export async function listOwnDevices(db: Database, account: string) {
  const rows = await db.select().from(devices).where(eq(devices.account, account));
  return rows
    .filter((row) => row.inboxTopic)
    .map((row) => ({
      deviceId: row.deviceId,
      ...(row.label ? { label: row.label } : {}),
      inboxTopic: row.inboxTopic as string,
      linkedAt: (row.linkedAt ?? new Date()).toISOString(),
      ...(row.revokedAt ? { revokedAt: row.revokedAt.toISOString() } : {}),
    }));
}

export async function setDeviceLabel(
  db: Database,
  account: string,
  deviceId: string,
  label: string,
) {
  const updated = await db
    .update(devices)
    .set({ label })
    .where(and(eq(devices.account, account), eq(devices.deviceId, deviceId)))
    .returning();
  if (updated.length === 0) throw new HttpError(404, ErrorCode.NOT_FOUND, "device not found");
}

export type { WsHub };
