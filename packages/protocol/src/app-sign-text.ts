import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64Url, encodeBase64Url } from "./b64url.js";
import { hexToBytes, isHederaId } from "./bytes.js";
import { deriveDeviceId } from "./device-id.js";
import { isWalletSignText } from "./sign-headers.js";

export const APP_REGISTRATION_HEADER = "gram: register app v1";
export const APP_REGISTRATION_DISCLAIMER =
  "Signing this message registers the app and domains above with Gram. It does not move funds or authorize any transaction.";
export const APP_ADMIN_HEADER = "gram/app/admin/v1";
export const APP_MANAGE_HEADER = "gram/app/manage/v1";
export const APP_KEYS_REVOKE_ALL_HEADER = "gram/app/keys/revoke-all/v1";
export const BUSINESS_DEVICE_REGISTRATION_HEADER = "gram: register business server device v1";
export const BUSINESS_DEVICE_REGISTRATION_VERSION_LINE = "v: 1";
export const BUSINESS_DEVICE_REGISTRATION_DISCLAIMER =
  "Signing this message links the business server device above to your account. It does not move funds or authorize any transaction.";
export const BUSINESS_DEVICES_REVOKE_ALL_HEADER = "gram/business-devices/revoke-all/v1";

export const APP_ADMIN_ACTIONS = ["approve", "reject", "suspend"] as const;
export type AppAdminAction = (typeof APP_ADMIN_ACTIONS)[number];

export const APP_MANAGE_ACTIONS = [
  "update_domains",
  "update_origins",
  "update_capabilities",
  "issue_key",
  "revoke_keys",
  "update_webhook",
  "delete_webhook",
  "rotate_webhook_secret",
] as const;
export type AppManageAction = (typeof APP_MANAGE_ACTIONS)[number];

export const APP_CAPABILITIES = ["notify", "embed", "context", "webhooks", "business"] as const;
export type AppCapability = (typeof APP_CAPABILITIES)[number];

export const APP_KEY_SCOPES = ["notify:send", "context:write", "webhooks:read", "usage:read"] as const;
export type AppKeyScope = (typeof APP_KEY_SCOPES)[number];

export const APP_WALLET_SIGN_HEADERS = [
  APP_REGISTRATION_HEADER,
  APP_ADMIN_HEADER,
  APP_MANAGE_HEADER,
  APP_KEYS_REVOKE_ALL_HEADER,
  BUSINESS_DEVICE_REGISTRATION_HEADER,
  BUSINESS_DEVICES_REVOKE_ALL_HEADER,
] as const;

const APP_ID = /^dapp_[0-9a-f]{32}$/;
const NONCE = /^[0-9a-f]{32}$/;
const REVISION = /^[1-9][0-9]*$/;
const SERVER_DOMAIN = /^[a-z0-9.-]{1,253}$/;
const NAME = /^[\x21-\x7e](?:[\x20-\x7e]{0,58}[\x21-\x7e])?$/;
const IPV4_LITERAL = /^(\d{1,3}\.){3}\d{1,3}$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;
const SIGNING_KEY = /^[0-9a-f]{64}$/;
const KEY_ID = /^[0-9a-f]{32}$/;
const MS_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;
const B64_32 = /^[A-Za-z0-9_-]{43}$/;

export interface AppRegistrationFields {
  server: string;
  appId: string;
  account: string;
  name: string;
  domains: string[];
  nonce: string;
  expiresAt: string;
}

export interface AppAdminFields {
  server: string;
  action: AppAdminAction;
  appId: string;
  revision: number;
  capabilities: AppCapability[];
  capabilitiesCsv: string;
  nonce: string;
  expiresAt: string;
}

export interface AppManageFields {
  server: string;
  appId: string;
  action: AppManageAction;
  revision: number;
  requestHash: string;
  nonce: string;
  expiresAt: string;
}

export interface AppKeysRevokeAllFields {
  server: string;
  appId: string;
  ownerAccount: string;
  nonce: string;
  expiresAt: string;
}

export interface BusinessDeviceRegistrationFields {
  server: string;
  appId: string;
  account: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  inboxTopic: string;
  dirTopic: string;
  revokeDeviceId: string | null;
  revokeDeviceSigningKeyHex: string | null;
  nonce: string;
  expiresAt: string;
  bindingExpiresAt: string;
}

export interface BusinessDevicesRevokeAllFields {
  server: string;
  appId: string;
  ownerAccount: string;
  devicesHash: string;
  nonce: string;
  expiresAt: string;
}

export type AppManageMutation =
  | { action: "update_domains"; domains: string[] }
  | { action: "update_origins"; embedOrigins: string[] }
  | { action: "update_capabilities"; capabilities: string[] }
  | { action: "issue_key"; scopes: string[] }
  | { action: "revoke_keys"; keyIds: string[] }
  | {
      action: "update_webhook";
      url: string;
      events: string[];
      mode: "content_free" | "sealed";
      sealingKey?: string;
    }
  | { action: "delete_webhook" }
  | { action: "rotate_webhook_secret" };

function field(line: string | undefined, name: string): string | null {
  if (line === undefined) return null;
  const prefix = name + ": ";
  if (!line.startsWith(prefix)) return null;
  const value = line.slice(prefix.length);
  return value.length === 0 ? null : value;
}

/** Strict ISO UTC with exactly three millisecond digits. Second-precision stamps are rejected. */
function parseUtcMs(value: string): number | null {
  const match = MS_TIMESTAMP.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const milli = Number(match[7]);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, milli);
  const date = new Date(ms);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== milli
  ) {
    return null;
  }
  return date.toISOString() === value ? ms : null;
}

export function isAppId(value: string): boolean {
  return APP_ID.test(value);
}

export function isAppNonce(value: string): boolean {
  return NONCE.test(value);
}

export function isAppRevision(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && Number.isSafeInteger(value);
}

export function isValidAppDomain(host: string): boolean {
  if (host.length < 1 || host.length > 253) return false;
  if (host.includes(":") || host.includes("/") || host.includes("*") || host.endsWith(".")) return false;
  if (IPV4_LITERAL.test(host)) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (labels.every((label) => /^\d+$/.test(label))) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

function isServer(value: string): boolean {
  return SERVER_DOMAIN.test(value) && isValidAppDomain(value);
}

function isName(value: string): boolean {
  if (value.length < 1 || value.length > 60 || !NAME.test(value)) return false;
  if (value.includes(": ")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

const BINDING_MAX_LIFETIME_MS = 180 * 24 * 60 * 60 * 1000;

/** Binding expiry must still be in the future and at most 180 days from now. */
function bindingExpiryIsAllowed(bindingExpiresAt: string): boolean {
  const bindingMs = parseUtcMs(bindingExpiresAt);
  if (bindingMs === null) return false;
  const now = Date.now();
  return bindingMs > now && bindingMs <= now + BINDING_MAX_LIFETIME_MS;
}

function isB64Hash(value: string): boolean {
  if (!B64_32.test(value)) return false;
  const raw = decodeBase64Url(value);
  return raw !== null && raw.length === 32;
}

function sortedUnique(values: readonly string[]): string[] | null {
  if (values.length === 0) return null;
  if (new Set(values).size !== values.length) return null;
  const sorted = [...values].sort();
  if (sorted.some((value, index) => value !== values[index])) return null;
  return sorted;
}

/** Builder-side normalization. Parsers still require the text itself to be sorted and unique. */
function normalizeSortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function parseDomains(value: string): string[] | null {
  const domains = value.split(",");
  if (domains.length < 1 || domains.length > 5) return null;
  if (!domains.every((domain) => isValidAppDomain(domain))) return null;
  return sortedUnique(domains);
}

function isCapability(value: string): value is AppCapability {
  return (APP_CAPABILITIES as readonly string[]).includes(value);
}

function isScope(value: string): value is AppKeyScope {
  return (APP_KEY_SCOPES as readonly string[]).includes(value);
}

function isAdminAction(value: string): value is AppAdminAction {
  return (APP_ADMIN_ACTIONS as readonly string[]).includes(value);
}

function isManageAction(value: string): value is AppManageAction {
  return (APP_MANAGE_ACTIONS as readonly string[]).includes(value);
}

/** Sorted capabilities joined by ",". Empty only for reject and suspend. */
export function formatCapabilitiesCsv(action: AppAdminAction, capabilities: readonly string[]): string {
  if (action !== "approve") return "";
  const sorted = normalizeSortedUnique(capabilities);
  if (sorted.length === 0 || !sorted.every(isCapability)) {
    throw new Error("approve capabilitiesCsv must be a non-empty capability list");
  }
  return sorted.join(",");
}

function parseCapabilitiesCsv(action: AppAdminAction, csv: string): AppCapability[] | null {
  if (action !== "approve") return csv === "" ? [] : null;
  if (csv.length === 0) return null;
  const parts = csv.split(",");
  const sorted = sortedUnique(parts);
  if (!sorted || !sorted.every(isCapability)) return null;
  if (sorted.join(",") !== csv) return null;
  return sorted;
}

function parseJsonStringArray(text: string, length: number): string[] | null {
  if (typeof text !== "string" || !isWalletSignText(text) || text.includes("\n")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== length) return null;
  if (!parsed.every((item) => typeof item === "string")) return null;
  if (JSON.stringify(parsed) !== text) return null;
  return parsed as string[];
}

function hashCanonical(value: unknown): string {
  return encodeBase64Url(sha256(new TextEncoder().encode(JSON.stringify(value))));
}

export function appManageRequestHash(mutation: AppManageMutation): string {
  switch (mutation.action) {
    case "update_domains": {
      const domains = sortedUnique(mutation.domains);
      if (!domains || !domains.every(isValidAppDomain) || domains.length > 5) {
        throw new Error("update_domains mutation is not canonical");
      }
      return hashCanonical(["domains", domains]);
    }
    case "update_origins": {
      const origins = sortedUnique(mutation.embedOrigins);
      if (!origins || origins.length > 10) throw new Error("update_origins mutation is not canonical");
      return hashCanonical(["embedOrigins", origins]);
    }
    case "update_capabilities": {
      const capabilities = normalizeSortedUnique(mutation.capabilities);
      if (capabilities.length === 0 || !capabilities.every(isCapability)) {
        throw new Error("update_capabilities mutation is not canonical");
      }
      return hashCanonical(["capabilities", capabilities]);
    }
    case "issue_key": {
      const scopes = normalizeSortedUnique(mutation.scopes);
      if (scopes.length === 0 || scopes.length > 4 || !scopes.every(isScope)) {
        throw new Error("issue_key mutation is not canonical");
      }
      return hashCanonical(["scopes", scopes]);
    }
    case "revoke_keys": {
      const keyIds = sortedUnique(mutation.keyIds);
      if (!keyIds || !keyIds.every((id) => KEY_ID.test(id))) {
        throw new Error("revoke_keys mutation is not canonical");
      }
      return hashCanonical(["revoke_keys", keyIds]);
    }
    case "update_webhook": {
      const events = sortedUnique(mutation.events);
      if (!events || events.length > 10) throw new Error("update_webhook mutation is not canonical");
      if (mutation.mode !== "content_free" && mutation.mode !== "sealed") {
        throw new Error("update_webhook mutation is not canonical");
      }
      const sealingKey = mutation.sealingKey ?? "";
      if (mutation.mode === "content_free" && sealingKey !== "") {
        throw new Error("update_webhook mutation is not canonical");
      }
      if (mutation.mode === "sealed" && !isB64Hash(sealingKey)) {
        throw new Error("update_webhook mutation is not canonical");
      }
      return hashCanonical(["webhook", mutation.url, events, mutation.mode, sealingKey]);
    }
    case "delete_webhook":
      return hashCanonical(["delete_webhook"]);
    case "rotate_webhook_secret":
      return hashCanonical(["rotate_webhook_secret"]);
  }
}

export function businessDevicesHash(devices: readonly { deviceId: string; deviceSigningKeyHex: string }[]): string {
  const pairs = devices.map((device) => [device.deviceId, device.deviceSigningKeyHex] as [string, string]);
  if (pairs.some(([id, key]) => !DEVICE_ID.test(id) || !SIGNING_KEY.test(key))) {
    throw new Error("business devices hash input is not canonical");
  }
  const sorted = [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  if (new Set(sorted.map((pair) => pair[0])).size !== sorted.length) {
    throw new Error("business devices hash input is not canonical");
  }
  return hashCanonical(sorted);
}

export function buildAppRegistrationText(input: AppRegistrationFields): string {
  const domains = parseDomains(input.domains.join(","));
  if (
    !isServer(input.server) ||
    !isAppId(input.appId) ||
    !isHederaId(input.account) ||
    !isName(input.name) ||
    domains === null ||
    !isAppNonce(input.nonce) ||
    parseUtcMs(input.expiresAt) === null
  ) {
    throw new Error("app registration text is not canonical");
  }
  const text = [
    APP_REGISTRATION_HEADER,
    "server: " + input.server,
    "network: hedera:mainnet",
    "app-id: " + input.appId,
    "account: " + input.account,
    "name: " + input.name,
    "domains: " + domains.join(","),
    "nonce: " + input.nonce,
    "expires-at: " + input.expiresAt,
    APP_REGISTRATION_DISCLAIMER,
  ].join("\n");
  if (!isWalletSignText(text)) throw new Error("app registration text is not canonical");
  return text;
}

export function parseAppRegistrationText(text: string): AppRegistrationFields | null {
  if (typeof text !== "string" || text.endsWith("\n") || !isWalletSignText(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 10) return null;
  if (lines[0] !== APP_REGISTRATION_HEADER || lines[2] !== "network: hedera:mainnet") return null;
  if (lines[9] !== APP_REGISTRATION_DISCLAIMER) return null;
  const server = field(lines[1], "server");
  const appId = field(lines[3], "app-id");
  const account = field(lines[4], "account");
  const name = field(lines[5], "name");
  const domainsLine = field(lines[6], "domains");
  const nonce = field(lines[7], "nonce");
  const expiresAt = field(lines[8], "expires-at");
  if (!server || !appId || !account || !name || !domainsLine || !nonce || !expiresAt) return null;
  const domains = parseDomains(domainsLine);
  if (
    !isServer(server) ||
    !isAppId(appId) ||
    !isHederaId(account) ||
    !isName(name) ||
    domains === null ||
    !isAppNonce(nonce) ||
    parseUtcMs(expiresAt) === null
  ) {
    return null;
  }
  const parsed = { server, appId, account, name, domains, nonce, expiresAt };
  return buildAppRegistrationText(parsed) === text ? parsed : null;
}

export function buildAppAdminText(input: Omit<AppAdminFields, "capabilitiesCsv">): string {
  if (!isAdminAction(input.action) || !isServer(input.server) || !isAppId(input.appId) || !isAppRevision(input.revision)) {
    throw new Error("app admin text is not canonical");
  }
  if (!isAppNonce(input.nonce) || parseUtcMs(input.expiresAt) === null) {
    throw new Error("app admin text is not canonical");
  }
  const capabilitiesCsv = formatCapabilitiesCsv(input.action, input.capabilities);
  const text = JSON.stringify([
    APP_ADMIN_HEADER,
    input.server,
    "hedera:mainnet",
    input.action,
    input.appId,
    String(input.revision),
    capabilitiesCsv,
    input.nonce,
    input.expiresAt,
  ]);
  if (!isWalletSignText(text)) throw new Error("app admin text is not canonical");
  return text;
}

export function parseAppAdminText(text: string): AppAdminFields | null {
  if (!text.startsWith('["' + APP_ADMIN_HEADER + '"')) return null;
  const parsed = parseJsonStringArray(text, 9);
  if (!parsed) return null;
  const [header, server, network, action, appId, revisionText, capabilitiesCsv, nonce, expiresAt] = parsed;
  if (header !== APP_ADMIN_HEADER || network !== "hedera:mainnet" || action === undefined || !isAdminAction(action)) {
    return null;
  }
  if (!server || !isServer(server) || !appId || !isAppId(appId) || !revisionText || !REVISION.test(revisionText)) {
    return null;
  }
  const revision = Number(revisionText);
  if (!isAppRevision(revision) || String(revision) !== revisionText) return null;
  if (capabilitiesCsv === undefined) return null;
  const capabilities = parseCapabilitiesCsv(action, capabilitiesCsv);
  if (capabilities === null || !nonce || !isAppNonce(nonce) || !expiresAt || parseUtcMs(expiresAt) === null) {
    return null;
  }
  return { server, action, appId, revision, capabilities, capabilitiesCsv, nonce, expiresAt };
}

export function buildAppManageText(input: AppManageFields): string {
  if (
    !isServer(input.server) ||
    !isAppId(input.appId) ||
    !isManageAction(input.action) ||
    !isAppRevision(input.revision) ||
    !isB64Hash(input.requestHash) ||
    !isAppNonce(input.nonce) ||
    parseUtcMs(input.expiresAt) === null
  ) {
    throw new Error("app manage text is not canonical");
  }
  const text = JSON.stringify([
    APP_MANAGE_HEADER,
    input.server,
    "hedera:mainnet",
    input.appId,
    input.action,
    String(input.revision),
    input.requestHash,
    input.nonce,
    input.expiresAt,
  ]);
  if (!isWalletSignText(text)) throw new Error("app manage text is not canonical");
  return text;
}

export function parseAppManageText(text: string): AppManageFields | null {
  if (!text.startsWith('["' + APP_MANAGE_HEADER + '"')) return null;
  const parsed = parseJsonStringArray(text, 9);
  if (!parsed) return null;
  const [header, server, network, appId, action, revisionText, requestHash, nonce, expiresAt] = parsed;
  if (header !== APP_MANAGE_HEADER || network !== "hedera:mainnet" || action === undefined || !isManageAction(action)) {
    return null;
  }
  if (!server || !isServer(server) || !appId || !isAppId(appId) || !revisionText || !REVISION.test(revisionText)) {
    return null;
  }
  const revision = Number(revisionText);
  if (!isAppRevision(revision) || String(revision) !== revisionText) return null;
  if (!requestHash || !isB64Hash(requestHash) || !nonce || !isAppNonce(nonce)) return null;
  if (!expiresAt || parseUtcMs(expiresAt) === null) return null;
  return { server, appId, action, revision, requestHash, nonce, expiresAt };
}

export function buildAppKeysRevokeAllText(input: AppKeysRevokeAllFields): string {
  if (
    !isServer(input.server) ||
    !isAppId(input.appId) ||
    !isHederaId(input.ownerAccount) ||
    !isAppNonce(input.nonce) ||
    parseUtcMs(input.expiresAt) === null
  ) {
    throw new Error("app keys revoke-all text is not canonical");
  }
  const text = JSON.stringify([
    APP_KEYS_REVOKE_ALL_HEADER,
    input.server,
    "hedera:mainnet",
    input.appId,
    input.ownerAccount,
    input.nonce,
    input.expiresAt,
  ]);
  if (!isWalletSignText(text)) throw new Error("app keys revoke-all text is not canonical");
  return text;
}

export function parseAppKeysRevokeAllText(text: string): AppKeysRevokeAllFields | null {
  if (!text.startsWith('["' + APP_KEYS_REVOKE_ALL_HEADER + '"')) return null;
  const parsed = parseJsonStringArray(text, 7);
  if (!parsed) return null;
  const [header, server, network, appId, ownerAccount, nonce, expiresAt] = parsed;
  if (header !== APP_KEYS_REVOKE_ALL_HEADER || network !== "hedera:mainnet") return null;
  if (!server || !isServer(server) || !appId || !isAppId(appId) || !ownerAccount || !isHederaId(ownerAccount)) {
    return null;
  }
  if (!nonce || !isAppNonce(nonce) || !expiresAt || parseUtcMs(expiresAt) === null) return null;
  return { server, appId, ownerAccount, nonce, expiresAt };
}

function derivedDeviceId(deviceId: string, keyHex: string): boolean {
  if (!DEVICE_ID.test(deviceId) || !SIGNING_KEY.test(keyHex)) return false;
  const raw = hexToBytes(keyHex);
  if (!raw) return false;
  try {
    return deriveDeviceId(raw) === deviceId;
  } catch {
    return false;
  }
}

export function buildBusinessDeviceRegistrationText(input: BusinessDeviceRegistrationFields): string {
  const revoking = input.revokeDeviceId !== null;
  if (
    !isServer(input.server) ||
    !isAppId(input.appId) ||
    !isHederaId(input.account) ||
    !derivedDeviceId(input.deviceId, input.deviceSigningKeyHex) ||
    !isHederaId(input.inboxTopic) ||
    !isHederaId(input.dirTopic) ||
    !isAppNonce(input.nonce) ||
    parseUtcMs(input.expiresAt) === null ||
    !bindingExpiryIsAllowed(input.bindingExpiresAt)
  ) {
    throw new Error("business device registration text is not canonical");
  }
  if (revoking) {
    if (
      input.revokeDeviceId === null ||
      input.revokeDeviceSigningKeyHex === null ||
      !derivedDeviceId(input.revokeDeviceId, input.revokeDeviceSigningKeyHex) ||
      input.revokeDeviceId === input.deviceId
    ) {
      throw new Error("business device registration text is not canonical");
    }
  } else if (input.revokeDeviceSigningKeyHex !== null) {
    throw new Error("business device registration text is not canonical");
  }
  const text = [
    BUSINESS_DEVICE_REGISTRATION_HEADER,
    BUSINESS_DEVICE_REGISTRATION_VERSION_LINE,
    "server: " + input.server,
    "network: mainnet",
    "app-id: " + input.appId,
    "account: " + input.account,
    "device-id: " + input.deviceId,
    "device-signing-key-ed25519: " + input.deviceSigningKeyHex,
    "inbox-topic: " + input.inboxTopic,
    "dir-topic: " + input.dirTopic,
    "revoke-device-id: " + (input.revokeDeviceId ?? "none"),
    "revoke-device-signing-key-ed25519: " + (input.revokeDeviceSigningKeyHex ?? "none"),
    "nonce: " + input.nonce,
    "expires-at: " + input.expiresAt,
    "binding-expires-at: " + input.bindingExpiresAt,
    BUSINESS_DEVICE_REGISTRATION_DISCLAIMER,
  ].join("\n");
  if (!isWalletSignText(text)) throw new Error("business device registration text is not canonical");
  return text;
}

export function parseBusinessDeviceRegistrationText(text: string): BusinessDeviceRegistrationFields | null {
  if (typeof text !== "string" || text.endsWith("\n") || !isWalletSignText(text)) return null;
  const lines = text.split("\n");
  if (lines.length !== 16) return null;
  if (lines[0] !== BUSINESS_DEVICE_REGISTRATION_HEADER || lines[1] !== BUSINESS_DEVICE_REGISTRATION_VERSION_LINE) {
    return null;
  }
  if (lines[3] !== "network: mainnet" || lines[15] !== BUSINESS_DEVICE_REGISTRATION_DISCLAIMER) return null;
  const server = field(lines[2], "server");
  const appId = field(lines[4], "app-id");
  const account = field(lines[5], "account");
  const deviceId = field(lines[6], "device-id");
  const deviceSigningKeyHex = field(lines[7], "device-signing-key-ed25519");
  const inboxTopic = field(lines[8], "inbox-topic");
  const dirTopic = field(lines[9], "dir-topic");
  const revokeId = field(lines[10], "revoke-device-id");
  const revokeKey = field(lines[11], "revoke-device-signing-key-ed25519");
  const nonce = field(lines[12], "nonce");
  const expiresAt = field(lines[13], "expires-at");
  const bindingExpiresAt = field(lines[14], "binding-expires-at");
  if (
    !server ||
    !appId ||
    !account ||
    !deviceId ||
    !deviceSigningKeyHex ||
    !inboxTopic ||
    !dirTopic ||
    !revokeId ||
    !revokeKey ||
    !nonce ||
    !expiresAt ||
    !bindingExpiresAt
  ) {
    return null;
  }
  let revokeDeviceId: string | null = null;
  let revokeDeviceSigningKeyHex: string | null = null;
  if (revokeId === "none" || revokeKey === "none") {
    if (revokeId !== "none" || revokeKey !== "none") return null;
  } else {
    revokeDeviceId = revokeId;
    revokeDeviceSigningKeyHex = revokeKey;
  }
  const parsed: BusinessDeviceRegistrationFields = {
    server,
    appId,
    account,
    deviceId,
    deviceSigningKeyHex,
    inboxTopic,
    dirTopic,
    revokeDeviceId,
    revokeDeviceSigningKeyHex,
    nonce,
    expiresAt,
    bindingExpiresAt,
  };
  try {
    return buildBusinessDeviceRegistrationText(parsed) === text ? parsed : null;
  } catch {
    return null;
  }
}

export function buildBusinessDevicesRevokeAllText(input: BusinessDevicesRevokeAllFields): string {
  if (
    !isServer(input.server) ||
    !isAppId(input.appId) ||
    !isHederaId(input.ownerAccount) ||
    !isB64Hash(input.devicesHash) ||
    !isAppNonce(input.nonce) ||
    parseUtcMs(input.expiresAt) === null
  ) {
    throw new Error("business devices revoke-all text is not canonical");
  }
  const text = JSON.stringify([
    BUSINESS_DEVICES_REVOKE_ALL_HEADER,
    input.server,
    "hedera:mainnet",
    input.appId,
    input.ownerAccount,
    input.devicesHash,
    input.nonce,
    input.expiresAt,
  ]);
  if (!isWalletSignText(text)) throw new Error("business devices revoke-all text is not canonical");
  return text;
}

export function parseBusinessDevicesRevokeAllText(text: string): BusinessDevicesRevokeAllFields | null {
  if (!text.startsWith('["' + BUSINESS_DEVICES_REVOKE_ALL_HEADER + '"')) return null;
  const parsed = parseJsonStringArray(text, 8);
  if (!parsed) return null;
  const [header, server, network, appId, ownerAccount, devicesHash, nonce, expiresAt] = parsed;
  if (header !== BUSINESS_DEVICES_REVOKE_ALL_HEADER || network !== "hedera:mainnet") return null;
  if (!server || !isServer(server) || !appId || !isAppId(appId) || !ownerAccount || !isHederaId(ownerAccount)) {
    return null;
  }
  if (!devicesHash || !isB64Hash(devicesHash) || !nonce || !isAppNonce(nonce)) return null;
  if (!expiresAt || parseUtcMs(expiresAt) === null) return null;
  return { server, appId, ownerAccount, devicesHash, nonce, expiresAt };
}

export function isAppWalletSignText(text: string): boolean {
  if (typeof text !== "string") return false;
  if (
    text.startsWith('["' + APP_ADMIN_HEADER + '"') ||
    text.startsWith('["' + APP_MANAGE_HEADER + '"') ||
    text.startsWith('["' + APP_KEYS_REVOKE_ALL_HEADER + '"') ||
    text.startsWith('["' + BUSINESS_DEVICES_REVOKE_ALL_HEADER + '"')
  ) {
    return true;
  }
  const first = text.split("\n", 1)[0] ?? "";
  return first === APP_REGISTRATION_HEADER || first === BUSINESS_DEVICE_REGISTRATION_HEADER;
}
