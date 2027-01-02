import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeBase64Url } from "./b64url.js";
import { bytesToHex, hexToBytes } from "./bytes.js";
import { deriveDeviceId } from "./device-id.js";
import { isWalletSignText } from "./sign-headers.js";

export const WALLET_SIGNIN_HEADER = "gram: sign in and link device";
export const WALLET_SIGNIN_VERSION_LINE = "v: 2";
export const WALLET_SIGNIN_DISCLAIMER =
  "Signing this message signs you in to Gram and links the device key above to your account. It does not move funds or authorize any transaction.";
export const WALLET_SIGNIN_REVOKE_DISCLAIMER =
  "Signing this message signs you in to Gram, links the device key above to your account, and revokes the previous device named above. It does not move funds or authorize any transaction.";
export const WALLET_SIGNIN_AUTH_TTL_MS = 300_000;
export const WALLET_SIGNIN_BINDING_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;
export const DEVICE_LOGIN_PROOF_PREFIX = "gram/login-device/v2\n";

export interface WalletSigninMessageFields {
  domain: string;
  network: "mainnet";
  account: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  inboxTopic: string;
  dirTopic: string;
  revokeDeviceId: string | null;
  revokeDeviceSigningKeyHex: string | null;
  issuedAt: string;
  authExpiresAt: string;
  expiresAt: string;
  nonce: string;
}

const DOMAIN = /^[a-z0-9.-]{1,253}$/;
const HEDERA_ID = /^0\.0\.(0|[1-9][0-9]*)$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;
const SIGNING_KEY = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A 32-byte Ed25519 point that decodes and is not in the small-order torsion subgroup. */
export function isUsableEd25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  try {
    if (ed25519.Point.fromBytes(key, true).isSmallOrder()) return false;
    return !ed25519.Point.fromBytes(key).isSmallOrder();
  } catch {
    return false;
  }
}

export function isPrintableAsciiWithLf(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) continue;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function isoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function timestampMs(value: string): number | null {
  if (!TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return isoSeconds(new Date(ms)) === value ? ms : null;
}

export function deviceIdForPubKey(devicePubKey: string): string | null {
  const raw = decodeBase64Url(devicePubKey);
  if (!raw || raw.length !== 32 || !isUsableEd25519Key(raw)) return null;
  return deriveDeviceId(raw);
}

export function signingKeyHex(devicePubKey: string): string | null {
  const raw = decodeBase64Url(devicePubKey);
  if (!raw || raw.length !== 32) return null;
  return bytesToHex(raw);
}

function derivedIdMatches(deviceId: string, keyHex: string): boolean {
  if (!DEVICE_ID.test(deviceId) || !SIGNING_KEY.test(keyHex)) return false;
  const raw = hexToBytes(keyHex);
  if (!raw || !isUsableEd25519Key(raw)) return false;
  try {
    return deriveDeviceId(raw) === deviceId;
  } catch {
    return false;
  }
}

export function buildWalletSigninMessage(f: WalletSigninMessageFields): string {
  const revoking = f.revokeDeviceId !== null;
  const lines = [
    WALLET_SIGNIN_HEADER,
    WALLET_SIGNIN_VERSION_LINE,
    "domain: " + f.domain,
    "network: " + f.network,
    "account: " + f.account,
    "device-id: " + f.deviceId,
    "device-signing-key-ed25519: " + f.deviceSigningKeyHex,
    "inbox-topic: " + f.inboxTopic,
    "dir-topic: " + f.dirTopic,
    "revoke-device-id: " + (f.revokeDeviceId ?? "none"),
    "revoke-device-signing-key-ed25519: " + (f.revokeDeviceSigningKeyHex ?? "none"),
    "issued-at: " + f.issuedAt,
    "auth-expires-at: " + f.authExpiresAt,
    "expires-at: " + f.expiresAt,
    "nonce: " + f.nonce,
    "",
    revoking ? WALLET_SIGNIN_REVOKE_DISCLAIMER : WALLET_SIGNIN_DISCLAIMER,
  ];
  const text = lines.join("\n");
  if (!isWalletSignText(text) || new TextEncoder().encode(text).length !== text.length) {
    throw new Error("wallet sign-in message must be printable ASCII plus LF");
  }
  if (parseWalletSigninMessage(text) === null) {
    throw new Error("wallet sign-in message fields are not canonical");
  }
  return text;
}

function field(line: string | undefined, name: string): string | null {
  if (line === undefined) return null;
  const prefix = name + ": ";
  if (!line.startsWith(prefix)) return null;
  const value = line.slice(prefix.length);
  return value.length === 0 ? null : value;
}

/** Strict parser: fixed order, exact field names, no trailing newline, printable ASCII + LF. */
export function parseWalletSigninMessage(text: string): WalletSigninMessageFields | null {
  if (typeof text !== "string" || text.endsWith("\n") || !isWalletSignText(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 17) return null;
  if (lines[0] !== WALLET_SIGNIN_HEADER || lines[1] !== WALLET_SIGNIN_VERSION_LINE) return null;
  if (lines[15] !== "") return null;

  const domain = field(lines[2], "domain");
  const network = field(lines[3], "network");
  const account = field(lines[4], "account");
  const deviceId = field(lines[5], "device-id");
  const deviceSigningKeyHex = field(lines[6], "device-signing-key-ed25519");
  const inboxTopic = field(lines[7], "inbox-topic");
  const dirTopic = field(lines[8], "dir-topic");
  const revokeId = field(lines[9], "revoke-device-id");
  const revokeKey = field(lines[10], "revoke-device-signing-key-ed25519");
  const issuedAt = field(lines[11], "issued-at");
  const authExpiresAt = field(lines[12], "auth-expires-at");
  const expiresAt = field(lines[13], "expires-at");
  const nonce = field(lines[14], "nonce");
  if (
    domain === null ||
    network === null ||
    account === null ||
    deviceId === null ||
    deviceSigningKeyHex === null ||
    inboxTopic === null ||
    dirTopic === null ||
    revokeId === null ||
    revokeKey === null ||
    issuedAt === null ||
    authExpiresAt === null ||
    expiresAt === null ||
    nonce === null
  ) {
    return null;
  }
  if (!DOMAIN.test(domain) || network !== "mainnet") return null;
  if (!HEDERA_ID.test(account) || !HEDERA_ID.test(inboxTopic) || !HEDERA_ID.test(dirTopic)) return null;
  if (!derivedIdMatches(deviceId, deviceSigningKeyHex) || !NONCE.test(nonce)) return null;

  let revokeDeviceId: string | null = null;
  let revokeDeviceSigningKeyHex: string | null = null;
  if (revokeId === "none" || revokeKey === "none") {
    if (revokeId !== "none" || revokeKey !== "none" || lines[16] !== WALLET_SIGNIN_DISCLAIMER) return null;
  } else {
    if (lines[16] !== WALLET_SIGNIN_REVOKE_DISCLAIMER) return null;
    if (!derivedIdMatches(revokeId, revokeKey) || revokeId === deviceId) return null;
    revokeDeviceId = revokeId;
    revokeDeviceSigningKeyHex = revokeKey;
  }

  const issued = timestampMs(issuedAt);
  const authExpires = timestampMs(authExpiresAt);
  const expires = timestampMs(expiresAt);
  if (issued === null || authExpires === null || expires === null) return null;
  if (authExpires !== issued + WALLET_SIGNIN_AUTH_TTL_MS) return null;
  if (expires <= issued || expires - issued > WALLET_SIGNIN_BINDING_LIFETIME_MS) return null;

  return {
    domain,
    network: "mainnet",
    account,
    deviceId,
    deviceSigningKeyHex,
    inboxTopic,
    dirTopic,
    revokeDeviceId,
    revokeDeviceSigningKeyHex,
    issuedAt,
    authExpiresAt,
    expiresAt,
    nonce,
  };
}
