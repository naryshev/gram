import { sha256 } from "@noble/hashes/sha2.js";
import { encodeUtf8, hexToBytes, parseTimestampMs } from "./bytes.js";
import { deriveDeviceId } from "./device-id.js";
import { ProtocolError } from "./errors.js";
import {
  isAppId,
  isAppSessionAccount,
  isSessionId,
} from "./app-session-identity.js";
import {
  APP_SESSION_HEADER,
  APP_SESSION_REVOKE_HEADER,
  APP_SESSION_SERVICE_REVOKE_HEADER,
  isWalletSignText,
} from "./sign-headers.js";
import type { Bytes } from "./types.js";
import { isUsableEd25519Key } from "./wallet-signin-message.js";

export const APP_SESSION_DOMAIN = "gram/app-session/v1\n";
export const APP_SESSION_REVOKE_DOMAIN = "gram/app-session-revoke/v1\n";
export const APP_SESSION_POP_DOMAIN = "gram/app-session-pop/v1\n";
export const SESSION_CONTEXT_KEY_DOMAIN = "gram/context/session-key/v1";
export const DEVICE_CONTEXT_KEY_DOMAIN = "gram/context/device-key/v1";

export const APP_SESSION_SCOPE = "chat:app-threads";
export const APP_SESSION_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const APP_SESSION_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** G4 / G14: grant `issued-at` may be at most this far after the stored validation time. */
export const APP_SESSION_GRANT_TIME_SKEW_MS = 5 * 60 * 1000;
export const APP_SESSION_GRANT_TIME_SKEW_NS = 5n * 60n * 1_000_000_000n;

const HCS_TIMESTAMP = /^(\d+)\.(\d{1,9})$/;

const VERSION_LINE = "v: 1";
const GRANT_DISCLAIMER =
  "Signing this message allows this app to open encrypted chats for your account inside Gram until expires-at. It does not move funds or authorize any transaction.";
const REVOKE_DISCLAIMER =
  "Signing this message revokes the embedded app session above. It does not move funds or authorize any transaction.";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const GRANTOR_DEVICE = /^device:([0-9a-f]{16})$/;

export type AppSessionPurpose = "new" | "renew";
export type AppSessionGrantor = "wallet" | `device:${string}`;
export type AppSessionServiceReason =
  | "consent-revoked"
  | "owner-blocked"
  | "app-suspended"
  | "origin-removed"
  | "evicted";

export interface AppSessionGrantFields {
  network: "mainnet";
  account: string;
  appId: string;
  origin: string;
  sessionId: string;
  sessionSigningKeyHex: string;
  sessionContextKeyHex: string | null;
  scope: typeof APP_SESSION_SCOPE;
  purpose: AppSessionPurpose;
  firstIssuedAt: string;
  requestId: string | null;
  grantor: AppSessionGrantor;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
}

export interface AppSessionRevokeFields {
  network: "mainnet";
  account: string;
  appId: string;
  sessionId: string | "*";
  grantor: AppSessionGrantor;
  issuedAt: string;
  nonce: string;
}

export interface AppSessionServiceRevokeFields {
  network: "mainnet";
  keyId: string;
  account: string;
  appId: string;
  sessionId: string | "*";
  origin: string | null;
  reason: AppSessionServiceReason;
  issuedAt: string;
  nonce: string;
}

const SERVICE_REASONS: readonly AppSessionServiceReason[] = [
  "consent-revoked",
  "owner-blocked",
  "app-suspended",
  "origin-removed",
  "evicted",
];

function field(line: string | undefined, name: string): string | null {
  if (line === undefined) return null;
  const prefix = `${name}: `;
  if (!line.startsWith(prefix)) return null;
  const value = line.slice(prefix.length);
  return value.length === 0 ? null : value;
}

function hasLaterGramHeader(text: string): boolean {
  const lines = text.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").startsWith("gram: ")) return true;
  }
  return false;
}

function canonicalWalletText(text: string): boolean {
  return (
    typeof text === "string" &&
    !text.endsWith("\n") &&
    isWalletSignText(text) &&
    !hasLaterGramHeader(text)
  );
}

/** Canonical https origin: `URL.origin` equals the input, no path, userinfo, query, or hash. */
export function isCanonicalHttpsOrigin(origin: string): boolean {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 256) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:") return false;
    if (url.username !== "" || url.password !== "") return false;
    if (url.search !== "" || url.hash !== "") return false;
    return url.origin === origin;
  } catch {
    return false;
  }
}

function parseGrantor(value: string): AppSessionGrantor | null {
  if (value === "wallet") return "wallet";
  const match = GRANTOR_DEVICE.exec(value);
  return match?.[1] ? (`device:${match[1]}` as const) : null;
}

function sessionKeyError(sessionId: string, sessionSigningKeyHex: string): string | null {
  if (!isSessionId(sessionId)) return "session-id must be 16 lowercase hex chars";
  if (!HEX64.test(sessionSigningKeyHex)) {
    return "session-signing-key must be 64 lowercase hex chars";
  }
  const raw = hexToBytes(sessionSigningKeyHex);
  if (!raw || raw.length !== 32 || !isUsableEd25519Key(raw)) {
    return "session-signing-key must be a usable Ed25519 public key";
  }
  let derived: string;
  try {
    derived = deriveDeviceId(raw);
  } catch {
    return "session-signing-key must be 32 bytes";
  }
  if (derived !== sessionId) return "session-id does not match SHA-256(session signing key)";
  return null;
}

function grantError(input: AppSessionGrantFields): string | null {
  if (input.network !== "mainnet") return "network must be mainnet";
  if (!isAppSessionAccount(input.account)) return "account must be 0.0.N without leading zeros";
  if (!isAppId(input.appId)) return "app-id must be dapp_ plus 32 lowercase hex chars";
  if (!isCanonicalHttpsOrigin(input.origin)) return "origin must be a canonical https origin";
  const keyError = sessionKeyError(input.sessionId, input.sessionSigningKeyHex);
  if (keyError) return keyError;
  if (input.sessionContextKeyHex !== null && !HEX64.test(input.sessionContextKeyHex)) {
    return "session-context-key must be 64 lowercase hex chars or none";
  }
  if (input.scope !== APP_SESSION_SCOPE) return "scope must be chat:app-threads";
  if (input.purpose !== "new" && input.purpose !== "renew") return "purpose must be new or renew";
  if (parseTimestampMs(input.firstIssuedAt) === null) {
    return "first-issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  }
  if (input.requestId !== null && !HEX32.test(input.requestId)) {
    return "request-id must be 32 lowercase hex chars or none";
  }
  if (input.purpose === "renew" && input.requestId !== null) {
    return "renewal request-id must be none";
  }
  if (parseGrantor(input.grantor) === null) return "grantor must be wallet or device:<16 hex>";
  const firstIssued = parseTimestampMs(input.firstIssuedAt);
  const issued = parseTimestampMs(input.issuedAt);
  const expires = parseTimestampMs(input.expiresAt);
  if (issued === null) return "issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (expires === null) return "expires-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (firstIssued === null) return "first-issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (expires <= issued) return "expires-at must be after issued-at";
  if (expires - issued > APP_SESSION_MAX_TTL_MS) return "grant lifetime exceeds 30 days";
  if (input.purpose === "new" && input.firstIssuedAt !== input.issuedAt) {
    return "purpose new requires first-issued-at equal to issued-at";
  }
  if (firstIssued > issued) return "first-issued-at must not be after issued-at";
  if (expires - firstIssued > APP_SESSION_MAX_TTL_MS) {
    return "expires-at is more than 30 days after first-issued-at";
  }
  if (!HEX32.test(input.nonce)) return "nonce must be 32 lowercase hex chars";
  return null;
}

function formatGrant(input: AppSessionGrantFields): string {
  return [
    APP_SESSION_HEADER,
    VERSION_LINE,
    `network: ${input.network}`,
    `account: ${input.account}`,
    `app-id: ${input.appId}`,
    `origin: ${input.origin}`,
    `session-id: ${input.sessionId}`,
    `session-signing-key: ${input.sessionSigningKeyHex}`,
    `session-context-key: ${input.sessionContextKeyHex ?? "none"}`,
    `scope: ${input.scope}`,
    `purpose: ${input.purpose}`,
    `first-issued-at: ${input.firstIssuedAt}`,
    `request-id: ${input.requestId ?? "none"}`,
    `grantor: ${input.grantor}`,
    `issued-at: ${input.issuedAt}`,
    `expires-at: ${input.expiresAt}`,
    `nonce: ${input.nonce}`,
    "",
    GRANT_DISCLAIMER,
  ].join("\n");
}

/** Canonical app-session grant. No trailing newline. */
export function buildAppSessionGrantText(input: AppSessionGrantFields): string {
  const error = grantError(input);
  if (error) throw new ProtocolError("malformed", error);
  const text = formatGrant(input);
  if (!canonicalWalletText(text)) {
    throw new ProtocolError("malformed", "app-session grant is not canonical wallet-sign text");
  }
  return text;
}

export function parseAppSessionGrantText(text: string): AppSessionGrantFields | null {
  if (!canonicalWalletText(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 19) return null;
  if (lines[0] !== APP_SESSION_HEADER || lines[1] !== VERSION_LINE) return null;
  if (lines[17] !== "" || lines[18] !== GRANT_DISCLAIMER) return null;
  const network = field(lines[2], "network");
  const account = field(lines[3], "account");
  const appId = field(lines[4], "app-id");
  const origin = field(lines[5], "origin");
  const sessionId = field(lines[6], "session-id");
  const sessionSigningKeyHex = field(lines[7], "session-signing-key");
  const sessionContextKey = field(lines[8], "session-context-key");
  const scope = field(lines[9], "scope");
  const purpose = field(lines[10], "purpose");
  const firstIssuedAt = field(lines[11], "first-issued-at");
  const requestId = field(lines[12], "request-id");
  const grantorRaw = field(lines[13], "grantor");
  const issuedAt = field(lines[14], "issued-at");
  const expiresAt = field(lines[15], "expires-at");
  const nonce = field(lines[16], "nonce");
  if (
    network !== "mainnet" ||
    account === null ||
    appId === null ||
    origin === null ||
    sessionId === null ||
    sessionSigningKeyHex === null ||
    sessionContextKey === null ||
    scope !== APP_SESSION_SCOPE ||
    (purpose !== "new" && purpose !== "renew") ||
    firstIssuedAt === null ||
    requestId === null ||
    grantorRaw === null ||
    issuedAt === null ||
    expiresAt === null ||
    nonce === null
  ) {
    return null;
  }
  const grantor = parseGrantor(grantorRaw);
  if (!grantor) return null;
  const input: AppSessionGrantFields = {
    network: "mainnet",
    account,
    appId,
    origin,
    sessionId,
    sessionSigningKeyHex,
    sessionContextKeyHex: sessionContextKey === "none" ? null : sessionContextKey,
    scope: APP_SESSION_SCOPE,
    purpose,
    firstIssuedAt,
    requestId: requestId === "none" ? null : requestId,
    grantor,
    issuedAt,
    expiresAt,
    nonce,
  };
  if (grantError(input)) return null;
  if (formatGrant(input) !== text) return null;
  return input;
}

function revokeError(input: AppSessionRevokeFields): string | null {
  if (input.network !== "mainnet") return "network must be mainnet";
  if (!isAppSessionAccount(input.account)) return "account must be 0.0.N without leading zeros";
  if (!isAppId(input.appId)) return "app-id must be dapp_ plus 32 lowercase hex chars";
  if (input.sessionId !== "*" && !isSessionId(input.sessionId)) {
    return "session-id must be 16 lowercase hex chars or *";
  }
  if (parseGrantor(input.grantor) === null) return "grantor must be wallet or device:<16 hex>";
  if (parseTimestampMs(input.issuedAt) === null) return "issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (!HEX32.test(input.nonce)) return "nonce must be 32 lowercase hex chars";
  return null;
}

function formatRevoke(input: AppSessionRevokeFields): string {
  return [
    APP_SESSION_REVOKE_HEADER,
    VERSION_LINE,
    `network: ${input.network}`,
    `account: ${input.account}`,
    `app-id: ${input.appId}`,
    `session-id: ${input.sessionId}`,
    `grantor: ${input.grantor}`,
    `issued-at: ${input.issuedAt}`,
    `nonce: ${input.nonce}`,
    "",
    REVOKE_DISCLAIMER,
  ].join("\n");
}

export function buildAppSessionRevokeText(input: AppSessionRevokeFields): string {
  const error = revokeError(input);
  if (error) throw new ProtocolError("malformed", error);
  const text = formatRevoke(input);
  if (!canonicalWalletText(text)) {
    throw new ProtocolError("malformed", "app-session revocation is not canonical wallet-sign text");
  }
  return text;
}

export function parseAppSessionRevokeText(text: string): AppSessionRevokeFields | null {
  if (!canonicalWalletText(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 11) return null;
  if (lines[0] !== APP_SESSION_REVOKE_HEADER || lines[1] !== VERSION_LINE) return null;
  if (lines[9] !== "" || lines[10] !== REVOKE_DISCLAIMER) return null;
  const network = field(lines[2], "network");
  const account = field(lines[3], "account");
  const appId = field(lines[4], "app-id");
  const sessionId = field(lines[5], "session-id");
  const grantorRaw = field(lines[6], "grantor");
  const issuedAt = field(lines[7], "issued-at");
  const nonce = field(lines[8], "nonce");
  if (
    network !== "mainnet" ||
    account === null ||
    appId === null ||
    sessionId === null ||
    grantorRaw === null ||
    issuedAt === null ||
    nonce === null
  ) {
    return null;
  }
  const grantor = parseGrantor(grantorRaw);
  if (!grantor) return null;
  if (sessionId !== "*" && !isSessionId(sessionId)) return null;
  const input: AppSessionRevokeFields = {
    network: "mainnet",
    account,
    appId,
    sessionId: sessionId === "*" ? "*" : sessionId,
    grantor,
    issuedAt,
    nonce,
  };
  if (revokeError(input)) return null;
  if (formatRevoke(input) !== text) return null;
  return input;
}

function isServiceReason(value: string): value is AppSessionServiceReason {
  return (SERVICE_REASONS as readonly string[]).includes(value);
}

function serviceRevokeError(input: AppSessionServiceRevokeFields): string | null {
  if (input.network !== "mainnet") return "network must be mainnet";
  if (!HEX16.test(input.keyId)) return "key-id must be 16 lowercase hex chars";
  if (!isAppSessionAccount(input.account)) return "account must be 0.0.N without leading zeros";
  if (!isAppId(input.appId)) return "app-id must be dapp_ plus 32 lowercase hex chars";
  if (input.sessionId !== "*" && !isSessionId(input.sessionId)) {
    return "session-id must be 16 lowercase hex chars or *";
  }
  if (!isServiceReason(input.reason)) return "reason is not a known service-revoke reason";
  if (input.reason === "origin-removed") {
    if (input.origin === null || !isCanonicalHttpsOrigin(input.origin)) {
      return "origin-removed requires a canonical https origin";
    }
  } else if (input.origin !== null) {
    return "origin must be - unless reason is origin-removed";
  }
  if (parseTimestampMs(input.issuedAt) === null) return "issued-at must be YYYY-MM-DDTHH:MM:SSZ";
  if (!HEX32.test(input.nonce)) return "nonce must be 32 lowercase hex chars";
  return null;
}

function formatServiceRevoke(input: AppSessionServiceRevokeFields): string {
  return [
    APP_SESSION_SERVICE_REVOKE_HEADER,
    VERSION_LINE,
    `network: ${input.network}`,
    `key-id: ${input.keyId}`,
    `account: ${input.account}`,
    `app-id: ${input.appId}`,
    `session-id: ${input.sessionId}`,
    `origin: ${input.origin ?? "-"}`,
    `reason: ${input.reason}`,
    `issued-at: ${input.issuedAt}`,
    `nonce: ${input.nonce}`,
  ].join("\n");
}

export function buildAppSessionServiceRevokeText(input: AppSessionServiceRevokeFields): string {
  const error = serviceRevokeError(input);
  if (error) throw new ProtocolError("malformed", error);
  const text = formatServiceRevoke(input);
  if (
    typeof text !== "string" ||
    text.endsWith("\n") ||
    !isWalletSignText(text) ||
    hasLaterGramHeader(text)
  ) {
    throw new ProtocolError("malformed", "service revoke statement is not canonical ASCII");
  }
  return text;
}

export function parseAppSessionServiceRevokeText(
  text: string,
): AppSessionServiceRevokeFields | null {
  if (typeof text !== "string" || text.endsWith("\n") || !isWalletSignText(text)) return null;
  if (hasLaterGramHeader(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 11) return null;
  if (lines[0] !== APP_SESSION_SERVICE_REVOKE_HEADER || lines[1] !== VERSION_LINE) return null;
  const network = field(lines[2], "network");
  const keyId = field(lines[3], "key-id");
  const account = field(lines[4], "account");
  const appId = field(lines[5], "app-id");
  const sessionId = field(lines[6], "session-id");
  const originRaw = field(lines[7], "origin");
  const reason = field(lines[8], "reason");
  const issuedAt = field(lines[9], "issued-at");
  const nonce = field(lines[10], "nonce");
  if (
    network !== "mainnet" ||
    keyId === null ||
    account === null ||
    appId === null ||
    sessionId === null ||
    originRaw === null ||
    reason === null ||
    issuedAt === null ||
    nonce === null
  ) {
    return null;
  }
  if (!isServiceReason(reason)) return null;
  if (sessionId !== "*" && !isSessionId(sessionId)) return null;
  const input: AppSessionServiceRevokeFields = {
    network: "mainnet",
    keyId,
    account,
    appId,
    sessionId: sessionId === "*" ? "*" : sessionId,
    origin: originRaw === "-" ? null : originRaw,
    reason,
    issuedAt,
    nonce,
  };
  if (serviceRevokeError(input)) return null;
  if (formatServiceRevoke(input) !== text) return null;
  return input;
}

function requireCanonicalGrant(text: string): void {
  if (!parseAppSessionGrantText(text)) {
    throw new ProtocolError("malformed", "signature covers a canonical app-session grant");
  }
}

function requireCanonicalRevoke(text: string): void {
  if (!parseAppSessionRevokeText(text)) {
    throw new ProtocolError("malformed", "signature covers a canonical app-session revocation");
  }
}

/** UTF-8 of `"gram/app-session/v1\n" + grantText`. */
export function appSessionDeviceSigningBytes(grantText: string): Bytes {
  requireCanonicalGrant(grantText);
  return encodeUtf8(APP_SESSION_DOMAIN + grantText);
}

/** UTF-8 of `"gram/app-session-revoke/v1\n" + revokeText`. */
export function appSessionRevokeDeviceSigningBytes(revokeText: string): Bytes {
  requireCanonicalRevoke(revokeText);
  return encodeUtf8(APP_SESSION_REVOKE_DOMAIN + revokeText);
}

/** `"gram/app-session-pop/v1\n" || sha256(grantText)`. */
export function appSessionPopBytes(grantText: string): Bytes {
  requireCanonicalGrant(grantText);
  const prefix = encodeUtf8(APP_SESSION_POP_DOMAIN);
  const digest = sha256(encodeUtf8(grantText));
  const out = new Uint8Array(prefix.length + digest.length);
  out.set(prefix, 0);
  out.set(digest, prefix.length);
  return out;
}

export interface SessionContextKeySigningInput {
  account: string;
  appId: string;
  sessionId: string;
  publicKeyHex: string;
}

/**
 * UTF-8 of JSON `["gram/context/session-key/v1","hedera:mainnet",account,appId,sessionId,publicKey]`.
 * Distinct from the device context-key domain `gram/context/device-key/v1`.
 */
export function sessionContextKeySigningBytes(input: SessionContextKeySigningInput): Bytes {
  if (!isAppSessionAccount(input.account)) {
    throw new ProtocolError("malformed", "account must be 0.0.N without leading zeros");
  }
  if (!isAppId(input.appId)) {
    throw new ProtocolError("malformed", "app-id must be dapp_ plus 32 lowercase hex chars");
  }
  if (!isSessionId(input.sessionId)) {
    throw new ProtocolError("malformed", "session-id must be 16 lowercase hex chars");
  }
  if (!HEX64.test(input.publicKeyHex)) {
    throw new ProtocolError("malformed", "session context key must be 64 lowercase hex chars");
  }
  return encodeUtf8(
    JSON.stringify([
      SESSION_CONTEXT_KEY_DOMAIN,
      "hedera:mainnet",
      input.account,
      input.appId,
      input.sessionId,
      input.publicKeyHex,
    ]),
  );
}

/**
 * Renewal must keep first-issued-at, account, app-id, origin, session-id,
 * session-signing-key, and network of the original `purpose: new` grant.
 * Also requires `purpose: renew` and a later expiry.
 */
export function appSessionRenewalPreservesGrant(
  original: AppSessionGrantFields,
  renewal: AppSessionGrantFields,
): boolean {
  if (renewal.purpose !== "renew") return false;
  if (original.purpose !== "new") return false;
  if (renewal.firstIssuedAt !== original.firstIssuedAt) return false;
  if (renewal.account !== original.account) return false;
  if (renewal.appId !== original.appId) return false;
  if (renewal.origin !== original.origin) return false;
  if (renewal.sessionSigningKeyHex !== original.sessionSigningKeyHex) return false;
  if (renewal.sessionId !== original.sessionId) return false;
  if (renewal.network !== original.network) return false;
  const originalExpires = parseTimestampMs(original.expiresAt);
  const renewalExpires = parseTimestampMs(renewal.expiresAt);
  const originalIssued = parseTimestampMs(original.issuedAt);
  const renewalIssued = parseTimestampMs(renewal.issuedAt);
  if (
    originalExpires === null ||
    renewalExpires === null ||
    originalIssued === null ||
    renewalIssued === null
  ) {
    return false;
  }
  if (renewalIssued < originalIssued) return false;
  if (renewalExpires <= originalExpires) return false;
  if (renewal.nonce === original.nonce) return false;
  return grantError(original) === null && grantError(renewal) === null;
}

/** Full-precision HCS consensus timestamp `seconds.nanoseconds`. */
export function parseHcsConsensusTimestampNs(timestamp: string): bigint | null {
  if (typeof timestamp !== "string") return null;
  const match = HCS_TIMESTAMP.exec(timestamp);
  if (!match?.[1] || match[2] === undefined) return null;
  const seconds = BigInt(match[1]);
  const nanos = BigInt(match[2].padEnd(9, "0"));
  if (nanos >= 1_000_000_000n) return null;
  return seconds * 1_000_000_000n + nanos;
}

/**
 * G4: reject a grant whose `issued-at` is later than `validationTimestamp` plus 5 min.
 * Exactly 5 min is allowed. `issued-at` is the start of that UTC second.
 */
export function appSessionGrantIssuedAtWithinSkew(
  issuedAt: string,
  validationTimestamp: string,
): boolean {
  const issuedMs = parseTimestampMs(issuedAt);
  const validationNs = parseHcsConsensusTimestampNs(validationTimestamp);
  if (issuedMs === null || validationNs === null) return false;
  const issuedNs = BigInt(issuedMs) * 1_000_000n;
  return issuedNs <= validationNs + APP_SESSION_GRANT_TIME_SKEW_NS;
}

/** Nanosecond form of the same 5 min bound, for the G14 exact and +1 ns cases. */
export function appSessionTimeWithinSkew(eventNs: bigint, validationNs: bigint): boolean {
  if (typeof eventNs !== "bigint" || typeof validationNs !== "bigint") return false;
  if (eventNs < 0n || validationNs < 0n) return false;
  return eventNs <= validationNs + APP_SESSION_GRANT_TIME_SKEW_NS;
}

/**
 * S5 bound using `first-issued-at`, not the governing grant's `issued-at`.
 * A `*` revocation covers a session iff the session's first-issued-at is at or
 * before the revocation issued-at. Renewing before the revocation therefore
 * cannot escape a `*` revoke: the later renewal issued-at is ignored.
 */
export function appSessionStarRevocationCovers(
  grant: Pick<AppSessionGrantFields, "firstIssuedAt" | "account" | "appId">,
  revocation: {
    account: string;
    appId: string;
    sessionId: string | "*";
    issuedAt: string;
  },
): boolean {
  if (revocation.sessionId !== "*") return false;
  if (grant.account !== revocation.account || grant.appId !== revocation.appId) return false;
  const firstIssued = parseTimestampMs(grant.firstIssuedAt);
  const revokedAt = parseTimestampMs(revocation.issuedAt);
  if (firstIssued === null || revokedAt === null) return false;
  return firstIssued <= revokedAt;
}

/** Latest `expires-at` among already-parsed grants. Ties keep the later issued-at. */
export function governingAppSessionGrant(
  grants: readonly AppSessionGrantFields[],
): AppSessionGrantFields | null {
  let best: AppSessionGrantFields | null = null;
  let bestExpires = -1;
  let bestIssued = -1;
  for (const grant of grants) {
    const expires = parseTimestampMs(grant.expiresAt);
    const issued = parseTimestampMs(grant.issuedAt);
    if (expires === null || issued === null) return null;
    if (expires > bestExpires || (expires === bestExpires && issued > bestIssued)) {
      best = grant;
      bestExpires = expires;
      bestIssued = issued;
    }
  }
  return best;
}
