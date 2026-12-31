import { and, eq, gt, isNull } from "drizzle-orm";
import { ErrorCode } from "@gram/api-client";
import { decodeBase64Url } from "@gram/protocol";
import type { Database } from "../db/client.js";
import { deviceManageChallenges, devices, keyPackages } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { keyTypeFromMirror, verifyWalletSignature } from "../crypto/wallet.js";
import { revokeDeviceTokens } from "../auth/service.js";
import type { ApiRuntime } from "../runtime.js";
import { revokeDevice } from "./service.js";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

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
 * device token. Binds account, action, target deviceId (for revoke), nonce, and expiry.
 */
export async function createManageChallenge(
  db: Database,
  account: string,
  action: ManageAction,
  deviceId: string | null,
) {
  if (action === "revoke" && !deviceId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "deviceId is required to revoke");
  }
  const nonce = nonceHex();
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  const text = [
    "gram: manage devices v: 1",
    "network: mainnet",
    `account: ${account}`,
    `action: ${action}`,
    `device-id: ${action === "revoke" ? deviceId : "-"}`,
    `nonce: ${nonce}`,
    `expires-at: ${iso(expiresAt)}`,
    "",
    "Signing this message lets Gram list or revoke devices of this account. It does not move funds.",
  ].join("\n");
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
      .map((row) => {
        const raw = decodeBase64Url(row.devicePk);
        return {
          deviceId: row.deviceId,
          name: row.label ?? row.deviceLabel ?? "Gram device",
          linkedAt: (row.linkedAt ?? new Date()).toISOString(),
          lastSeen: (row.lastSeenAt ?? row.linkedAt ?? new Date()).toISOString(),
          deviceSigningKeyHex: raw ? Buffer.from(raw).toString("hex") : "",
        };
      }),
  };
}

/**
 * Wallet-authorized device revoke using a single-use nonce challenge naming the
 * account, device ID, and expiry. If a canonical KEY_REVOKE envelope is also provided,
 * delegates to revokeDevice so peers receive the signed directory revocation.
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
    envelope?: string;
  },
) {
  await consumeChallenge(db, runtime, {
    account: input.account,
    action: "revoke",
    deviceId: input.deviceId,
    nonce: input.nonce,
    sig: input.sig,
    keyType: input.keyType,
  });
  if (input.envelope) {
    return revokeDevice(db, runtime, input.envelope, null);
  }
  const target = await db
    .select()
    .from(devices)
    .where(and(eq(devices.account, input.account), eq(devices.deviceId, input.deviceId)))
    .limit(1);
  if (!target[0] || target[0].status !== "active") {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "device is not active");
  }
  await db
    .update(devices)
    .set({
      status: "revoked",
      revokedAt: new Date(),
    })
    .where(and(eq(devices.account, input.account), eq(devices.deviceId, input.deviceId)));
  await revokeDeviceTokens(db, input.account, input.deviceId);
  await db
    .delete(keyPackages)
    .where(and(eq(keyPackages.account, input.account), eq(keyPackages.deviceId, input.deviceId)));
  runtime.hub.disconnectDevice(input.account, input.deviceId);
  runtime.hub.publishDir({ type: "dir", account: input.account });
  return { revoked: true, deviceId: input.deviceId };
}

export async function replacedDeviceForInstallation(
  db: Database,
  account: string,
  deviceId: string,
  installationId: string | null,
) {
  const rows = await db.select().from(devices).where(eq(devices.account, account));
  const self = rows.find((row) => row.deviceId === deviceId);
  const installation = installationId ?? self?.installationId ?? null;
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
