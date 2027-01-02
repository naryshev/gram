import { and, eq, gt, isNull, lt } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import {
  buildRevocationText,
  decodeBase64Url,
  decodeEnvelope,
  decodeKeyRevokeBody,
  EnvelopeKind,
  parseRevocationAny,
} from "@gram/protocol";
import type { Database } from "../db/client.js";
import { deviceManageChallenges, devices } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { keyTypeFromMirror, verifyWalletSignature } from "../crypto/wallet.js";
import type { ApiRuntime } from "../runtime.js";
import { revokeDevice } from "./service.js";
import { assertRevocationPolicy } from "./revocation-policy.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DUMMY_KEY_HEX = "0".repeat(64);

function iso(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function nonceHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("hex");
}

export type ManageAction = "list" | "revoke";

/**
 * Single-use wallet challenge for listing or revoking devices without an active
 * device token. For "revoke", builds the canonical KEY_REVOKE text directly so
 * one wallet signature authorizes both the single-use challenge and the signed
 * HCS KEY_REVOKE envelope (B1). Prunes expired challenges to bound table size.
 */
export async function createManageChallenge(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  action: ManageAction,
  deviceId: string | null,
) {
  if (action === "revoke" && !deviceId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "deviceId is required to revoke");
  }
  const now = new Date();
  // Prune expired challenges so unauthenticated challenge creation cannot grow the table unboundedly.
  await db.delete(deviceManageChallenges).where(lt(deviceManageChallenges.expiresAt, now));

  const nonce = nonceHex();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);

  let text: string;
  if (action === "revoke" && deviceId) {
    const target = await db
      .select()
      .from(devices)
      .where(and(eq(devices.account, account), eq(devices.deviceId, deviceId)))
      .limit(1);
    const rawPk = target[0]?.status === "active" ? decodeBase64Url(target[0].devicePk) : null;
    const deviceSigningKeyHex = rawPk ? Buffer.from(rawPk).toString("hex") : DUMMY_KEY_HEX;
    text = buildRevocationText({
      network: "mainnet",
      account,
      deviceId,
      deviceSigningKeyHex,
      dirTopic: runtime.directoryTopic,
      issuedAt: iso(now),
      nonce,
    });
  } else {
    text = [
      "gram: manage devices v: 1",
      "network: mainnet",
      `account: ${account}`,
      `action: ${action}`,
      "device-id: -",
      `nonce: ${nonce}`,
      `expires-at: ${iso(expiresAt)}`,
      "",
      "Signing this message lets Gram list devices of this account. It does not move funds.",
    ].join("\n");
  }

  await db.insert(deviceManageChallenges).values({
    nonce,
    account,
    action,
    deviceId: action === "revoke" ? deviceId : null,
    text,
    expiresAt,
  });
  return { nonce, text, expiresAt: iso(expiresAt) };
}

async function consumeChallenge(
  db: Database,
  runtime: ApiRuntime,
  input: {
    account: string;
    action: ManageAction;
    deviceId: string | null;
    nonce: string;
    sig: string;
    keyType: "ed25519" | "ecdsa";
  },
) {
  const rows = await db
    .select()
    .from(deviceManageChallenges)
    .where(eq(deviceManageChallenges.nonce, input.nonce))
    .limit(1);
  const row = rows[0];
  if (
    !row ||
    row.account !== input.account ||
    row.action !== input.action ||
    (row.deviceId ?? null) !== (input.action === "revoke" ? input.deviceId : null)
  ) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device management challenge is invalid");
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device management challenge expired");
  }
  const accountKey = await runtime.relay.getAccountKey(input.account);
  const expected = keyTypeFromMirror(accountKey);
  if (!expected || expected !== input.keyType) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "keyType does not match the account key");
  }
  if (!verifyWalletSignature({ text: row.text, signatureMapB64url: input.sig, key: accountKey })) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "wallet signature verification failed");
  }
  // Atomically consume single-use nonce AFTER signature check so an attacker cannot
  // burn someone else's challenge with a bogus signature, and a valid signature cannot replay.
  const consumed = await db
    .update(deviceManageChallenges)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(deviceManageChallenges.nonce, input.nonce),
        isNull(deviceManageChallenges.consumedAt),
        gt(deviceManageChallenges.expiresAt, new Date()),
      ),
    )
    .returning();
  if (consumed.length === 0) {
    throw new HttpError(401, ErrorCode.UNAUTHORIZED, "device management challenge already used");
  }
  return row;
}

export async function listDevicesWithWallet(
  db: Database,
  runtime: ApiRuntime,
  input: { account: string; nonce: string; sig: string; keyType: "ed25519" | "ecdsa" },
) {
  await consumeChallenge(db, runtime, { ...input, action: "list", deviceId: null });
  const rows = await db.select().from(devices).where(eq(devices.account, input.account));
  return {
    devices: rows
      .filter((row) => row.status === "active")
      .map((row) => ({
        deviceId: row.deviceId,
        name: row.label ?? row.deviceLabel ?? "Gram device",
        linkedAt: (row.linkedAt ?? new Date()).toISOString(),
        lastSeen: (row.lastSeenAt ?? row.linkedAt ?? new Date()).toISOString(),
      })),
  };
}

/**
 * Wallet-authorized device revoke using a single-use nonce challenge.
 * Requires a wallet-signed KEY_REVOKE envelope whose target matches the
 * challenged (account, deviceId) and routes through revokeDevice so HCS
 * publishes the verifiable revocation and peers downgrade the device (B1, C2).
 */
export async function revokeDeviceWithWalletChallenge(
  db: Database,
  runtime: ApiRuntime,
  input: {
    account: string;
    deviceId: string;
    nonce: string;
    sig: string;
    keyType: "ed25519" | "ecdsa";
    envelope: string;
  },
) {
  if (!input.envelope) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "signed KEY_REVOKE envelope is required");
  }
  const bytes = decodeBase64Url(input.envelope);
  const env = bytes ? decodeEnvelope(bytes) : null;
  const body =
    env && !env.offchain && env.kind === EnvelopeKind.KEY_REVOKE
      ? decodeKeyRevokeBody(env.body)
      : null;
  const parsed = body ? parseRevocationAny(body.text) : null;
  if (!body || !parsed || body.by !== "wallet") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "wallet-signed KEY_REVOKE envelope is invalid");
  }
  assertRevocationPolicy(runtime, body.by, parsed);
  // C2: enforce strict binding between the challenge target and the KEY_REVOKE envelope target.
  if (parsed.account !== input.account || parsed.deviceId !== input.deviceId) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "KEY_REVOKE envelope target does not match challenged device",
    );
  }
  if (parsed.nonce !== input.nonce) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "KEY_REVOKE envelope nonce does not match challenge",
    );
  }

  await consumeChallenge(db, runtime, {
    account: input.account,
    action: "revoke",
    deviceId: input.deviceId,
    nonce: input.nonce,
    sig: input.sig,
    keyType: input.keyType,
  });

  return revokeDevice(db, runtime, input.envelope, null);
}

/**
 * C7: Bind replaced-device lookup strictly to the authenticated caller device's
 * stored installation_id, never trusting the x-gram-installation-id header.
 */
export async function replacedDeviceForInstallation(
  db: Database,
  account: string,
  deviceId: string,
) {
  const rows = await db.select().from(devices).where(eq(devices.account, account));
  const self = rows.find((row) => row.deviceId === deviceId);
  const installation = self?.installationId ?? null;
  if (!installation) return { deviceId: null as string | null };
  const previous = rows.find(
    (row) =>
      row.status === "active" &&
      row.installationId === installation &&
      row.deviceId !== deviceId,
  );
  if (!previous) return { deviceId: null as string | null };
  const raw = decodeBase64Url(previous.devicePk);
  return {
    deviceId: previous.deviceId,
    deviceSigningKeyHex: raw ? Buffer.from(raw).toString("hex") : "",
  };
}

/**
 * R2-C1: the active device this installation would replace, for a browser that has no
 * device token yet. Bound to the installation id the browser presents; returns null
 * when the installation has no active device on this account.
 */
export async function replaceCandidateForInstallation(
  db: Database,
  account: string,
  installationId: string | null,
) {
  if (!installationId) return { deviceId: null as string | null };
  const rows = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.installationId, installationId)));
  const previous = rows.find((row) => row.status === "active");
  if (!previous) return { deviceId: null as string | null };
  const raw = decodeBase64Url(previous.devicePk);
  return {
    deviceId: previous.deviceId,
    deviceSigningKeyHex: raw ? Buffer.from(raw).toString("hex") : "",
  };
}
