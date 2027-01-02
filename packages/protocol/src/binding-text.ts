import { encodeUtf8, hexToBytes, isBindingAscii, isHederaId, parseTimestampMs } from "./bytes.js";
import { deriveDeviceId } from "./device-id.js";
import { ProtocolError } from "./errors.js";
import type { BindingInput, Bytes, Network, RevocationInput } from "./types.js";
import { DEVICE_REVOKE_DOMAIN } from "./types.js";
import {
  parseWalletSigninMessage,
  type WalletSigninMessageFields,
} from "./wallet-signin-message.js";

const LINK_HEADER = "gram: link device";
const REVOKE_HEADER = "gram: revoke device";
const VERSION_LINE = "v: 1";
const LINK_DISCLAIMER =
  "Signing this message links the device key above to your account for messaging. It does not move funds or authorize any transaction.";
const REVOKE_DISCLAIMER =
  "Signing this message revokes the device above. It does not move funds or authorize any transaction.";

/** 180 × 24h. The §4.3 example span is exactly this long. */
const MAX_BINDING_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;

const NONCE = /^[0-9a-f]{32}$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;
const SIGNING_KEY = /^[0-9a-f]{64}$/;

function isNetwork(s: string): s is Network {
  return s === "mainnet" || s === "testnet" || s === "previewnet";
}

function field(line: string | undefined, name: string): string | null {
  if (line === undefined) return null;
  const prefix = `${name}: `;
  if (!line.startsWith(prefix)) return null;
  const value = line.slice(prefix.length);
  if (value.length === 0) return null;
  return value;
}

function signingKeyError(deviceId: string, deviceSigningKeyHex: string): string | null {
  if (!DEVICE_ID.test(deviceId)) return "device-id must be 16 lowercase hex chars";
  if (!SIGNING_KEY.test(deviceSigningKeyHex)) {
    return "device signing key must be 64 lowercase hex chars";
  }
  const raw = hexToBytes(deviceSigningKeyHex);
  if (!raw) return "device signing key must be 64 lowercase hex chars";
  let derived: string;
  try {
    derived = deriveDeviceId(raw);
  } catch {
    return "device signing key must be 32 bytes";
  }
  if (derived !== deviceId) return "device-id does not match SHA-256(device signing key)";
  return null;
}

function commonError(input: {
  network: string;
  account: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  dirTopic: string;
  issuedAt: string;
  nonce: string;
}): string | null {
  if (!isNetwork(input.network)) return "network must be mainnet, testnet, or previewnet";
  if (!isHederaId(input.account)) return "account must be shard.realm.num without leading zeros";
  if (!isHederaId(input.dirTopic)) return "dir-topic must be shard.realm.num without leading zeros";
  if (parseTimestampMs(input.issuedAt) === null) return "issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (!NONCE.test(input.nonce)) return "nonce must be 32 lowercase hex chars";
  return signingKeyError(input.deviceId, input.deviceSigningKeyHex);
}

function bindingError(input: BindingInput): string | null {
  const common = commonError(input);
  if (common) return common;
  if (!isHederaId(input.inboxTopic))
    return "inbox-topic must be shard.realm.num without leading zeros";
  const issued = parseTimestampMs(input.issuedAt);
  const expires = parseTimestampMs(input.expiresAt);
  if (issued === null || expires === null) return "expires-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (expires <= issued) return "expires-at must be after issued-at";
  if (expires - issued > MAX_BINDING_LIFETIME_MS) return "binding lifetime exceeds 180 days";
  return null;
}

function revocationError(input: RevocationInput): string | null {
  return commonError(input);
}

function formatBinding(input: BindingInput): string {
  return [
    LINK_HEADER,
    VERSION_LINE,
    `network: ${input.network}`,
    `account: ${input.account}`,
    `device-id: ${input.deviceId}`,
    `device-signing-key-ed25519: ${input.deviceSigningKeyHex}`,
    `inbox-topic: ${input.inboxTopic}`,
    `dir-topic: ${input.dirTopic}`,
    `issued-at: ${input.issuedAt}`,
    `expires-at: ${input.expiresAt}`,
    `nonce: ${input.nonce}`,
    "",
    LINK_DISCLAIMER,
  ].join("\n");
}

function formatRevocation(input: RevocationInput): string {
  return [
    REVOKE_HEADER,
    VERSION_LINE,
    `network: ${input.network}`,
    `account: ${input.account}`,
    `device-id: ${input.deviceId}`,
    `device-signing-key-ed25519: ${input.deviceSigningKeyHex}`,
    `dir-topic: ${input.dirTopic}`,
    `issued-at: ${input.issuedAt}`,
    `nonce: ${input.nonce}`,
    "",
    REVOKE_DISCLAIMER,
  ].join("\n");
}

/** §4.3 link-device text. No trailing newline. Throws {@link ProtocolError} when the input is not valid. */
export function buildBindingText(input: BindingInput): string {
  const error = bindingError(input);
  if (error) throw new ProtocolError("malformed", error);
  return formatBinding(input);
}

/**
 * Strict §4.3 parser. Unknown, duplicate, reordered, or non-ASCII fields return null.
 * Recomputes `device-id` and rejects a mismatch (B1). Does not apply B4's clock
 * checks (`now`, consensus time); those need a verifier clock. Does reject a
 * lifetime over 180 days and `expires-at <= issued-at`.
 */
export function parseBindingText(text: string): BindingInput | null {
  if (typeof text !== "string" || !isBindingAscii(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 13) return null;
  if (lines[0] !== LINK_HEADER || lines[1] !== VERSION_LINE) return null;
  if (lines[11] !== "" || lines[12] !== LINK_DISCLAIMER) return null;
  const network = field(lines[2], "network");
  const account = field(lines[3], "account");
  const deviceId = field(lines[4], "device-id");
  const deviceSigningKeyHex = field(lines[5], "device-signing-key-ed25519");
  const inboxTopic = field(lines[6], "inbox-topic");
  const dirTopic = field(lines[7], "dir-topic");
  const issuedAt = field(lines[8], "issued-at");
  const expiresAt = field(lines[9], "expires-at");
  const nonce = field(lines[10], "nonce");
  if (
    network === null ||
    account === null ||
    deviceId === null ||
    deviceSigningKeyHex === null ||
    inboxTopic === null ||
    dirTopic === null ||
    issuedAt === null ||
    expiresAt === null ||
    nonce === null ||
    !isNetwork(network)
  ) {
    return null;
  }
  const input: BindingInput = {
    network,
    account,
    deviceId,
    deviceSigningKeyHex,
    inboxTopic,
    dirTopic,
    issuedAt,
    expiresAt,
    nonce,
  };
  if (bindingError(input)) return null;
  if (formatBinding(input) !== text) return null;
  return input;
}

/** §4.9 revocation text. No trailing newline. */
export function buildRevocationText(input: RevocationInput): string {
  const error = revocationError(input);
  if (error) throw new ProtocolError("malformed", error);
  return formatRevocation(input);
}

/** Strict §4.9 parser. Same device-id rule as {@link parseBindingText}. */
export function parseRevocationText(text: string): RevocationInput | null {
  if (typeof text !== "string" || !isBindingAscii(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 11) return null;
  if (lines[0] !== REVOKE_HEADER || lines[1] !== VERSION_LINE) return null;
  if (lines[9] !== "" || lines[10] !== REVOKE_DISCLAIMER) return null;
  const network = field(lines[2], "network");
  const account = field(lines[3], "account");
  const deviceId = field(lines[4], "device-id");
  const deviceSigningKeyHex = field(lines[5], "device-signing-key-ed25519");
  const dirTopic = field(lines[6], "dir-topic");
  const issuedAt = field(lines[7], "issued-at");
  const nonce = field(lines[8], "nonce");
  if (
    network === null ||
    account === null ||
    deviceId === null ||
    deviceSigningKeyHex === null ||
    dirTopic === null ||
    issuedAt === null ||
    nonce === null ||
    !isNetwork(network)
  ) {
    return null;
  }
  const input: RevocationInput = {
    network,
    account,
    deviceId,
    deviceSigningKeyHex,
    dirTopic,
    issuedAt,
    nonce,
  };
  if (revocationError(input)) return null;
  if (formatRevocation(input) !== text) return null;
  return input;
}

/** UTF-8 of `"gram/revoke/v1\n" + text`. Text must already be a canonical revocation. */
export function deviceRevokeSigningBytes(text: string): Bytes {
  if (!parseRevocationText(text)) {
    throw new ProtocolError(
      "malformed",
      "device revocation signature covers a canonical revocation text",
    );
  }
  return encodeUtf8(DEVICE_REVOKE_DOMAIN + text);
}

export type ParsedBinding =
  | (BindingInput & { version: 1 })
  | (WalletSigninMessageFields & { version: 2 });

/**
 * Strict v1/v2 binding dispatcher for peer verification. Reuses the canonical
 * v1 parser ({@link parseBindingText}) and v2 parser ({@link parseWalletSigninMessage}).
 * Rejects unknown versions and malformed messages. Does not enforce auth-expires-at
 * against the verifier clock.
 */
export function parseBindingAny(text: string): ParsedBinding | null {
  if (typeof text !== "string") return null;
  const v1 = parseBindingText(text);
  if (v1) return { ...v1, version: 1 };
  const v2 = parseWalletSigninMessage(text);
  if (v2) return { ...v2, version: 2 };
  return null;
}

export type ParsedRevocation =
  | (RevocationInput & { version: 1 })
  | (RevocationInput & {
      version: 2;
      domain: string;
      authExpiresAt: string;
      replacedByDeviceId: string;
    });

/**
 * Strict v1/v2 wallet revocation dispatcher for peer verification. Accepts a
 * canonical v1 revocation or a canonical v2 sign-in message that explicitly
 * names a revoked device.
 */
export function parseRevocationAny(text: string): ParsedRevocation | null {
  if (typeof text !== "string") return null;
  const v1 = parseRevocationText(text);
  if (v1) return { ...v1, version: 1 };
  const v2 = parseWalletSigninMessage(text);
  if (v2 && v2.revokeDeviceId !== null && v2.revokeDeviceSigningKeyHex !== null) {
    return {
      version: 2,
      network: v2.network,
      account: v2.account,
      deviceId: v2.revokeDeviceId,
      deviceSigningKeyHex: v2.revokeDeviceSigningKeyHex,
      dirTopic: v2.dirTopic,
      issuedAt: v2.issuedAt,
      nonce: v2.nonce,
      domain: v2.domain,
      authExpiresAt: v2.authExpiresAt,
      replacedByDeviceId: v2.deviceId,
    };
  }
  return null;
}
