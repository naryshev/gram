import { and, asc, eq, sql } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import {
  EnvelopeKind,
  parseBindingText,
  MAX_DEVICES_PER_ACCOUNT,
  decodeBase64Url,
  encodeBase64Url,
  encodeEnvelope,
} from "@gram/protocol";
import type { Database } from "../db/client.js";
import {
  accounts,
  devicePrepares,
  devices,
  keyPackages,
  refreshTokens,
  walletSigninChallenges,
} from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";
import { persistSubmit } from "../relay/cache.js";
import { keyTypeFromMirror } from "../crypto/wallet.js";
import { isUsableEd25519Key, verifyStrictEd25519, verifyWalletSigninSignature } from "../crypto/wallet-signin.js";
import { hashToken, randomBytes } from "./crypto.js";
import { issueTokens, revokeDeviceTokens } from "./service.js";
import {
  DEVICE_LOGIN_PROOF_PREFIX,
  WALLET_SIGNIN_AUTH_TTL_MS,
  WALLET_SIGNIN_BINDING_LIFETIME_MS,
  buildWalletSigninMessage,
  deviceIdForPubKey,
  isoSeconds,
  parseWalletSigninMessage,
  signingKeyHex,
} from "./wallet-signin-message.js";

export const WALLET_SIGNIN_NETWORK = "hedera:mainnet";
const INSTALLATION_ID = /^[A-Za-z0-9_-]{16,80}$/;

export class DeviceCapError extends HttpError {
  readonly devices: Array<Record<string, unknown>> | undefined;
  /** Device details are included only after both signatures have been verified. */
  constructor(devices?: Array<Record<string, unknown>>) {
    super(409, "DEVICE_CAP", "account already has 5 active devices");
    this.devices = devices;
  }
}

/** Same response for every pre-signature state rejection, so challenges do not enumerate accounts or devices. */
function challengeUnavailable(): HttpError {
  return new HttpError(400, ErrorCode.INVALID_REQUEST, "wallet sign-in is unavailable for this account or device");
}

/** Uniform 401 for the client; the reason is for the server log only. */
class WalletSigninFailure extends HttpError {
  constructor(readonly reason: string) {
    super(401, ErrorCode.UNAUTHORIZED, "wallet sign-in failed");
  }
}

function failed(reason: string): HttpError {
  return new WalletSigninFailure(reason);
}

const BINDING_REFRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function walletSigninFailureReason(error: unknown): string | null {
  return error instanceof WalletSigninFailure ? error.reason : null;
}

type DeviceRow = typeof devices.$inferSelect;

async function activeDevices(db: Database, account: string): Promise<DeviceRow[]> {
  const rows = await db
    .select()
    .from(devices)
    .where(eq(devices.account, account))
    .orderBy(asc(devices.linkedSeq), asc(devices.deviceId));
  return rows.filter((row) => row.status === "active");
}

function deviceListItem(row: DeviceRow) {
  return {
    deviceId: row.deviceId,
    inboxTopic: row.inboxTopic ?? "0.0.0",
    linkedAt: (row.linkedAt ?? new Date()).toISOString(),
  };
}

async function accountKeyOrThrow(runtime: ApiRuntime, account: string) {
  const key = await runtime.relay.getAccountKey(account);
  const keyType = keyTypeFromMirror(key);
  if (!keyType || (key.type === "ED25519" && !isUsableEd25519Key(Uint8Array.from(Buffer.from(key.keyHex, "hex"))))) {
    throw challengeUnavailable();
  }
  return { key, keyType };
}

export interface WalletSigninChallengeInput {
  account: string;
  devicePubKey: string;
  installationId: string;
  network?: string;
  revokeDeviceId?: string;
}

export async function createWalletSigninChallenge(
  db: Database,
  runtime: ApiRuntime,
  domain: string,
  input: WalletSigninChallengeInput,
) {
  if (!INSTALLATION_ID.test(input.installationId)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "installationId is invalid");
  }
  if (input.network !== undefined && input.network !== WALLET_SIGNIN_NETWORK) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "network must be hedera:mainnet");
  }
  const deviceId = deviceIdForPubKey(input.devicePubKey);
  const keyHex = signingKeyHex(input.devicePubKey);
  if (!deviceId || !keyHex) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "devicePubKey must decode to a valid 32-byte Ed25519 key");
  }
  await accountKeyOrThrow(runtime, input.account);

  const bound = await db.select().from(devices).where(eq(devices.devicePk, input.devicePubKey)).limit(1);
  if (bound[0] && (bound[0].account !== input.account || bound[0].status === "revoked")) {
    throw challengeUnavailable();
  }
  const sameActive = bound[0]?.status === "active" ? bound[0] : null;

  const active = await activeDevices(db, input.account);
  let revokeDeviceId: string | null = null;
  let revokeKeyHex: string | null = null;
  if (input.revokeDeviceId !== undefined) {
    const target = active.find((row) => row.deviceId === input.revokeDeviceId);
    if (!target || target.deviceId === deviceId) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "revokeDeviceId is not another active device of this account");
    }
    revokeDeviceId = target.deviceId;
    revokeKeyHex = signingKeyHex(target.devicePk);
    if (!revokeKeyHex) {
      throw new HttpError(409, ErrorCode.CONFLICT, "revoke target has no usable signing key");
    }
  } else if (!sameActive && active.length >= MAX_DEVICES_PER_ACCOUNT) {
    throw new DeviceCapError();
  }

  // Inbox topic: keep an active device's inbox; otherwise reuse the prepared topic like /v1/devices/prepare.
  let inboxTopic: string | null = sameActive?.inboxTopic ?? null;
  if (!inboxTopic || inboxTopic === "0.0.0") {
    const prior = await db
      .select()
      .from(devicePrepares)
      .where(and(eq(devicePrepares.account, input.account), eq(devicePrepares.devicePk, input.devicePubKey)))
      .limit(1);
    inboxTopic = prior[0]?.inboxTopic ?? null;
    if (!inboxTopic || inboxTopic === "0.0.0") {
      inboxTopic = await runtime.relay.createTopic({ memo: "gram/1 inbox", submitKey: true, adminKey: true });
    }
    const prepareExpiry = new Date(Date.now() + 30 * 60 * 1000);
    await db
      .insert(devicePrepares)
      .values({
        account: input.account,
        devicePk: input.devicePubKey,
        deviceId,
        inboxTopic,
        expiresAt: prepareExpiry,
        installationId: input.installationId,
      })
      .onConflictDoUpdate({
        target: [devicePrepares.account, devicePrepares.devicePk],
        set: { inboxTopic, expiresAt: prepareExpiry, deviceId },
      });
  }

  const issued = new Date(Math.floor(Date.now() / 1000) * 1000);
  const authExpires = new Date(issued.getTime() + WALLET_SIGNIN_AUTH_TTL_MS);
  const bindingExpires = new Date(issued.getTime() + WALLET_SIGNIN_BINDING_LIFETIME_MS);
  const nonce = Buffer.from(randomBytes(16)).toString("hex");
  const message = buildWalletSigninMessage({
    domain,
    network: "mainnet",
    account: input.account,
    deviceId,
    deviceSigningKeyHex: keyHex,
    inboxTopic,
    dirTopic: runtime.directoryTopic,
    revokeDeviceId,
    revokeDeviceSigningKeyHex: revokeKeyHex,
    issuedAt: isoSeconds(issued),
    authExpiresAt: isoSeconds(authExpires),
    expiresAt: isoSeconds(bindingExpires),
    nonce,
  });
  await db.insert(walletSigninChallenges).values({
    nonce,
    account: input.account,
    devicePk: input.devicePubKey,
    deviceId,
    installationId: input.installationId,
    network: WALLET_SIGNIN_NETWORK,
    domain,
    inboxTopic,
    dirTopic: runtime.directoryTopic,
    revokeDeviceId,
    message,
    issuedAt: issued,
    expiresAt: authExpires,
  });
  return {
    nonce,
    domain,
    network: WALLET_SIGNIN_NETWORK as "hedera:mainnet",
    issuedAt: isoSeconds(issued),
    expiresAt: isoSeconds(authExpires),
    message,
    deviceId,
    inboxTopic,
    dirTopic: runtime.directoryTopic,
    revokeDeviceId,
  };
}

export interface WalletSigninVerifyInput {
  account: string;
  devicePubKey: string;
  installationId: string;
  nonce: string;
  signature: string;
  deviceSignature: string;
  signatureType?: "ed25519" | "ecdsa_secp256k1";
  domain?: string;
  expiresAt?: string;
  network?: string;
}

function envelopeBytes(kind: number, body: unknown): Uint8Array {
  return encodeEnvelope({
    ver: 1,
    kind: kind as typeof EnvelopeKind.KEY_BINDING,
    offchain: false,
    body: new TextEncoder().encode(JSON.stringify(body)),
  });
}

function verifyDeviceProof(devicePubKey: string, message: string, signature: string): boolean {
  const pk = decodeBase64Url(devicePubKey);
  const sig = decodeBase64Url(signature);
  if (!pk || pk.length !== 32 || !sig || sig.length !== 64) return false;
  return verifyStrictEd25519(pk, new TextEncoder().encode(DEVICE_LOGIN_PROOF_PREFIX + message), sig);
}

export async function verifyWalletSignin(
  db: Database,
  runtime: ApiRuntime,
  jwtSecret: string,
  domain: string,
  input: WalletSigninVerifyInput,
) {
  if (!/^[0-9a-f]{32}$/.test(input.nonce)) throw failed("invalid_nonce_format");
  const rows = await db
    .select()
    .from(walletSigninChallenges)
    .where(eq(walletSigninChallenges.nonce, input.nonce))
    .limit(1);
  const challenge = rows[0];
  if (!challenge || challenge.nonce !== input.nonce) throw failed("unknown_nonce");
  if (challenge.expiresAt.getTime() <= Date.now()) throw failed("challenge_expired");
  if (challenge.account !== input.account) throw failed("account_mismatch");
  if (challenge.devicePk !== input.devicePubKey) throw failed("device_key_mismatch");
  if (challenge.installationId !== input.installationId) throw failed("installation_mismatch");
  if (challenge.domain !== domain || (input.domain !== undefined && input.domain !== challenge.domain)) {
    throw failed("domain_mismatch");
  }
  if (
    challenge.network !== WALLET_SIGNIN_NETWORK ||
    (input.network !== undefined && input.network !== challenge.network)
  ) {
    throw failed("network_mismatch");
  }
  if (input.expiresAt !== undefined && input.expiresAt !== isoSeconds(challenge.expiresAt)) {
    throw failed("expiry_mismatch");
  }
  const fields = parseWalletSigninMessage(challenge.message);
  if (!fields || fields.nonce !== challenge.nonce || fields.account !== challenge.account) {
    throw failed("invalid_stored_message");
  }

  const key = await runtime.relay.getAccountKey(challenge.account);
  const keyType = keyTypeFromMirror(key);
  if (!keyType || key.type === "UNSUPPORTED") throw failed("unsupported_key_type");
  if (key.type === "ED25519" && !isUsableEd25519Key(Uint8Array.from(Buffer.from(key.keyHex, "hex")))) {
    throw failed("invalid_account_key");
  }
  if (input.signatureType !== undefined) {
    const mapped = input.signatureType === "ecdsa_secp256k1" ? "ecdsa" : "ed25519";
    if (mapped !== keyType) throw failed("signature_type_mismatch");
  }
  // Verify only the stored bytes.
  if (!verifyWalletSigninSignature({ text: challenge.message, signatureB64url: input.signature, key })) {
    throw failed("invalid_wallet_signature");
  }
  if (!verifyDeviceProof(challenge.devicePk, challenge.message, input.deviceSignature)) throw failed("invalid_device_proof");
  const signatureHash = hashToken(input.signature);

  const outcome = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Database;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:device-cap:" + challenge.account}))`);
    const locked = await tx.execute(
      sql`SELECT consumed_at, signature_hash, result_device_id, result_replaced, session_jti, expires_at
          FROM wallet_signin_challenges WHERE nonce = ${challenge.nonce} FOR UPDATE`,
    );
    const state = (locked as unknown as Array<{
      consumed_at: Date | string | null;
      signature_hash: string | null;
      result_device_id: string | null;
      result_replaced: boolean | null;
      session_jti: string | null;
      expires_at: Date | string;
    }>)[0];
    if (!state) throw failed("unknown_nonce");
    if (new Date(state.expires_at).getTime() <= Date.now()) throw failed("challenge_expired");

    if (state.consumed_at !== null) {
      if (state.signature_hash !== signatureHash || !state.result_device_id) throw failed("nonce_replayed_with_different_signature");
      const device = await txDb
        .select()
        .from(devices)
        .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, state.result_device_id)))
        .limit(1);
      if (!device[0] || device[0].status !== "active") throw failed("replay_device_inactive");
      if (state.session_jti) {
        await txDb
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(eq(refreshTokens.id, state.session_jti));
      }
      const tokens = await issueTokens(txDb, jwtSecret, challenge.account, device[0].devicePk, device[0].deviceId);
      await txDb
        .update(walletSigninChallenges)
        .set({ sessionJti: tokens.jti })
        .where(eq(walletSigninChallenges.nonce, challenge.nonce));
      return { tokens, deviceId: device[0].deviceId, replaced: state.result_replaced ?? false, revokedDeviceId: null };
    }

    const bound = await txDb.select().from(devices).where(eq(devices.devicePk, challenge.devicePk)).limit(1);
    if (bound[0] && (bound[0].account !== challenge.account || bound[0].status === "revoked")) {
      throw new HttpError(409, ErrorCode.CONFLICT, "device signing key is already bound or revoked");
    }
    const existing = await txDb
      .select()
      .from(devices)
      .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, challenge.deviceId)))
      .limit(1);
    if (existing[0]?.status === "revoked") {
      throw new HttpError(409, ErrorCode.CONFLICT, "revoked device cannot be reactivated");
    }
    const sameActive = existing[0]?.status === "active" ? existing[0] : null;

    let target: DeviceRow | null = null;
    if (challenge.revokeDeviceId && challenge.revokeDeviceId !== challenge.deviceId) {
      const found = await txDb
        .select()
        .from(devices)
        .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, challenge.revokeDeviceId)))
        .limit(1);
      if (!found[0] || found[0].status !== "active" || signingKeyHex(found[0].devicePk) !== fields.revokeDeviceSigningKeyHex) {
        throw new HttpError(409, ErrorCode.CONFLICT, "revoke target is no longer an active device of this account");
      }
      target = found[0];
    }

    const active = await activeDevices(txDb, challenge.account);
    if (!sameActive && active.length - (target ? 1 : 0) >= MAX_DEVICES_PER_ACCOUNT) {
      throw new DeviceCapError(active.map(deviceListItem));
    }

    const now = new Date();
    let replaced = false;

    if (sameActive) {
      // Same active device signing in again: keep its inbox. Upgrade v1, or refresh v2 only
      // when it expires within 30 days, and only with a later expiry for the same device.
      const storedV2 = sameActive.bindingText ? parseWalletSigninMessage(sameActive.bindingText) : null;
      const storedV1 = sameActive.bindingText ? parseBindingText(sameActive.bindingText) : null;
      const storedExpiry = Date.parse(
        storedV2?.expiresAt ?? storedV1?.expiresAt ?? sameActive.expiresAt?.toISOString() ?? "",
      );
      const isV2 = sameActive.bindingVersion === "binding-v2" || storedV2 !== null;
      const isV1 = !isV2 && sameActive.bindingVersion === null;
      const refresh =
        (isV1 || (isV2 && now.getTime() >= storedExpiry - BINDING_REFRESH_WINDOW_MS)) &&
        Date.parse(fields.expiresAt) > storedExpiry &&
        fields.inboxTopic === sameActive.inboxTopic &&
        fields.deviceId === sameActive.deviceId &&
        fields.deviceSigningKeyHex === signingKeyHex(sameActive.devicePk) &&
        fields.revokeDeviceId === null;
      if (refresh) {
        const submitted = await runtime.relay.submit(
          runtime.directoryTopic,
          envelopeBytes(EnvelopeKind.KEY_BINDING, { v: 1, kt: keyType, text: challenge.message, sig: input.signature }),
          { maxChunks: 6 },
        );
        await persistSubmit(txDb, runtime.relay, runtime.directoryTopic, submitted.firstSeq, submitted.lastSeq);
        await txDb
          .update(devices)
          .set({
            bindingText: challenge.message,
            bindingSig: input.signature,
            bindingKeyType: keyType,
            bindingVersion: "binding-v2",
            linkedSeq: submitted.lastSeq,
            linkedConsensusTs: submitted.consensusTimestamp,
            linkedAt: challenge.issuedAt,
            expiresAt: new Date(fields.expiresAt),
            dirTopic: runtime.directoryTopic,
            lastSeenAt: now,
            installationId: challenge.installationId,
          })
          .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, challenge.deviceId)));
      } else {
        await txDb
          .update(devices)
          .set({ lastSeenAt: now })
          .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, challenge.deviceId)));
      }
    } else {
      // Publish the binding before the replacement revoke (same ordering as register).
      const submitted = await runtime.relay.submit(
        runtime.directoryTopic,
        envelopeBytes(EnvelopeKind.KEY_BINDING, { v: 1, kt: keyType, text: challenge.message, sig: input.signature }),
        { maxChunks: 6 },
      );
      await persistSubmit(txDb, runtime.relay, runtime.directoryTopic, submitted.firstSeq, submitted.lastSeq);
      await txDb.insert(accounts).values({ account: challenge.account, network: "mainnet" }).onConflictDoNothing();
      const values = {
        devicePk: challenge.devicePk,
        inboxTopic: challenge.inboxTopic,
        status: "active",
        linkedSeq: submitted.lastSeq,
        bindingText: challenge.message,
        bindingSig: input.signature,
        bindingKeyType: keyType,
        bindingVersion: "binding-v2",
        linkedAt: challenge.issuedAt,
        lastSeenAt: now,
        expiresAt: new Date(fields.expiresAt),
        linkedConsensusTs: submitted.consensusTimestamp,
        dirTopic: runtime.directoryTopic,
        installationId: challenge.installationId,
      };
      await txDb
        .insert(devices)
        .values({ account: challenge.account, deviceId: challenge.deviceId, ...values })
        .onConflictDoUpdate({ target: [devices.account, devices.deviceId], set: values });
    }

    if (target) {
      const revokeBytes = envelopeBytes(EnvelopeKind.KEY_REVOKE, {
        v: 1,
        by: "wallet",
        kt: keyType,
        text: challenge.message,
        sig: input.signature,
      });
      const revSubmitted = await runtime.relay.submit(runtime.directoryTopic, revokeBytes, { maxChunks: 6 });
      await persistSubmit(txDb, runtime.relay, runtime.directoryTopic, revSubmitted.firstSeq, revSubmitted.lastSeq);
      await txDb
        .update(devices)
        .set({
          status: "revoked",
          revokedAt: now,
          revokedSeq: revSubmitted.lastSeq,
          revokedConsensusTs: revSubmitted.consensusTimestamp,
          revokeEnvelope: encodeBase64Url(revokeBytes),
        })
        .where(and(eq(devices.account, challenge.account), eq(devices.deviceId, target.deviceId)));
      await revokeDeviceTokens(txDb, challenge.account, target.deviceId);
      await txDb
        .delete(keyPackages)
        .where(and(eq(keyPackages.account, challenge.account), eq(keyPackages.deviceId, target.deviceId)));
      replaced = true;
    }

    const tokens = await issueTokens(txDb, jwtSecret, challenge.account, challenge.devicePk, challenge.deviceId);
    await txDb
      .update(walletSigninChallenges)
      .set({
        consumedAt: now,
        signatureHash,
        resultDeviceId: challenge.deviceId,
        resultReplaced: replaced,
        sessionJti: tokens.jti,
      })
      .where(eq(walletSigninChallenges.nonce, challenge.nonce));
    return { tokens, deviceId: challenge.deviceId, replaced, revokedDeviceId: target?.deviceId ?? null };
  });

  if (outcome.revokedDeviceId) runtime.hub.disconnectDevice(challenge.account, outcome.revokedDeviceId);
  runtime.hub.publishDir({ type: "dir", account: challenge.account });
  return {
    access: outcome.tokens.access,
    refresh: outcome.tokens.refresh,
    deviceId: outcome.deviceId,
    replaced: outcome.replaced,
  };
}
