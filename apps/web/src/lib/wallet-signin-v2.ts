import {
  parseWalletSigninMessage,
  type WalletSigninMessageFields,
} from "@gram/protocol";
import type { WalletSigninChallengeResponse } from "@gram/api-client";
import { DEVICE_LIMIT_NOTICE, allowedWalletSigninDomains, walletSigninDomain } from "./config.js";

export interface DeviceCapListItem {
  deviceId: string;
  inboxTopic: string;
  linkedAt: string;
  name?: string;
  lastSeen?: string;
}

export class DeviceCapReachedError extends Error {
  readonly code = "DEVICE_CAP" as const;
  readonly accountId: string;
  readonly devices: DeviceCapListItem[] | undefined;

  constructor(accountId: string, devices?: DeviceCapListItem[]) {
    super(DEVICE_LIMIT_NOTICE);
    this.name = "DeviceCapReachedError";
    this.accountId = accountId;
    this.devices = devices;
  }
}

export class WalletSigninMismatchError extends Error {
  readonly code = "CHALLENGE_MISMATCH" as const;
  constructor(message: string) {
    super(message);
    this.name = "WalletSigninMismatchError";
  }
}

export class WalletLoginRejectedError extends Error {
  readonly code = "WALLET_REJECTED" as const;
  constructor(message = "The signing request was rejected in HashPack. Tap Try again when you are ready.") {
    super(message);
    this.name = "WalletLoginRejectedError";
  }
}

export class WalletLoginNoResponseError extends Error {
  readonly code = "WALLET_NO_RESPONSE" as const;
  constructor(message = "HashPack hasn't responded. Reconnect your wallet to retry.") {
    super(message);
    this.name = "WalletLoginNoResponseError";
  }
}

export interface ExpectedWalletSigninChallenge {
  accountId: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  expectedDomain?: string;
  allowedDomains?: readonly string[];
  expectedDirTopic?: string | null;
  revokeDeviceId?: string | null;
  expectedRevokeSigningKeyHex?: string | null;
  nowMs?: number;
}

/**
 * Strictly parse and validate a server-issued v2 sign-in challenge BEFORE
 * asking the wallet to sign it. Refuses on any mismatch with local state.
 */
export function validateWalletSigninChallenge(
  challenge: WalletSigninChallengeResponse,
  expected: ExpectedWalletSigninChallenge,
): WalletSigninMessageFields {
  const parsed = parseWalletSigninMessage(challenge.message);
  if (!parsed) {
    throw new WalletSigninMismatchError("Sign-in challenge message is not a canonical v2 message.");
  }
  const domain = expected.expectedDomain ?? walletSigninDomain();
  const allowed = expected.allowedDomains ?? allowedWalletSigninDomains();
  if (parsed.domain !== domain || challenge.domain !== domain || !allowed.includes(parsed.domain)) {
    throw new WalletSigninMismatchError("Sign-in challenge domain does not match Gram.");
  }
  if (parsed.network !== "mainnet" || challenge.network !== "hedera:mainnet") {
    throw new WalletSigninMismatchError("Sign-in challenge network must be Hedera mainnet.");
  }
  if (parsed.account !== expected.accountId) {
    throw new WalletSigninMismatchError("Sign-in challenge account does not match the connected wallet.");
  }
  if (parsed.deviceId !== expected.deviceId || challenge.deviceId !== expected.deviceId) {
    throw new WalletSigninMismatchError("Sign-in challenge device ID does not match this device.");
  }
  if (parsed.deviceSigningKeyHex !== expected.deviceSigningKeyHex) {
    throw new WalletSigninMismatchError("Sign-in challenge device key does not match this device.");
  }
  if (parsed.inboxTopic !== challenge.inboxTopic) {
    throw new WalletSigninMismatchError("Sign-in challenge inbox topic does not match the message.");
  }
  if (parsed.dirTopic !== challenge.dirTopic) {
    throw new WalletSigninMismatchError("Sign-in challenge directory topic does not match the message.");
  }
  if (expected.expectedDirTopic && parsed.dirTopic !== expected.expectedDirTopic) {
    throw new WalletSigninMismatchError("Sign-in challenge directory topic does not match Gram's directory.");
  }
  if (parsed.nonce !== challenge.nonce) {
    throw new WalletSigninMismatchError("Sign-in challenge nonce does not match the message.");
  }
  if (parsed.issuedAt !== challenge.issuedAt || parsed.authExpiresAt !== challenge.expiresAt) {
    throw new WalletSigninMismatchError("Sign-in challenge timestamps do not match the message.");
  }
  const expectedRevoke = expected.revokeDeviceId ?? null;
  if (parsed.revokeDeviceId !== expectedRevoke || challenge.revokeDeviceId !== expectedRevoke) {
    throw new WalletSigninMismatchError("Sign-in challenge replacement device does not match your selection.");
  }
  if (expectedRevoke !== null) {
    if (expectedRevoke === expected.deviceId) {
      throw new WalletSigninMismatchError("Sign-in challenge cannot revoke the device being linked.");
    }
    if (
      expected.expectedRevokeSigningKeyHex &&
      parsed.revokeDeviceSigningKeyHex !== expected.expectedRevokeSigningKeyHex
    ) {
      throw new WalletSigninMismatchError("Sign-in challenge replacement device key does not match the directory.");
    }
  }
  const now = expected.nowMs ?? Date.now();
  const authExpiresMs = Date.parse(parsed.authExpiresAt);
  if (!Number.isFinite(authExpiresMs) || authExpiresMs <= now) {
    throw new WalletSigninMismatchError("Sign-in challenge already expired. Tap Try again.");
  }
  return parsed;
}
