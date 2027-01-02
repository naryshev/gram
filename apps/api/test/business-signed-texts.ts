import { createHash } from "node:crypto";

export interface BusinessDevicePair {
  deviceId: string;
  deviceSigningKeyHex: string;
}

const APP_ID = /^dapp_[0-9a-f]{32}$/;
const ACCOUNT = /^0\.0\.(0|[1-9][0-9]*)$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;
const KEY = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;
const SERVER = /^[a-z0-9.-]+$/;

function requireValid(ok: boolean, name: string): void {
  if (!ok) throw new Error("invalid " + name);
}

function validTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function validDevice(d: BusinessDevicePair): boolean {
  return (
    DEVICE_ID.test(d.deviceId) &&
    KEY.test(d.deviceSigningKeyHex) &&
    createHash("sha256").update(Buffer.from(d.deviceSigningKeyHex, "hex")).digest("hex").slice(0, 16) === d.deviceId
  );
}

export function buildBusinessDeviceRegistrationText(input: {
  domain: string;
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
}): string {
  requireValid(SERVER.test(input.domain), "server");
  requireValid(APP_ID.test(input.appId), "appId");
  requireValid(ACCOUNT.test(input.account), "account");
  requireValid(validDevice(input), "device");
  requireValid(ACCOUNT.test(input.inboxTopic) && ACCOUNT.test(input.dirTopic), "topic");
  requireValid(NONCE.test(input.nonce), "nonce");
  requireValid(validTimestamp(input.expiresAt), "expiresAt");
  requireValid(validTimestamp(input.bindingExpiresAt), "bindingExpiresAt");
  if (input.revokeDeviceId !== null || input.revokeDeviceSigningKeyHex !== null) {
    requireValid(
      input.revokeDeviceId !== null &&
        input.revokeDeviceSigningKeyHex !== null &&
        input.revokeDeviceId !== input.deviceId &&
        validDevice({ deviceId: input.revokeDeviceId, deviceSigningKeyHex: input.revokeDeviceSigningKeyHex }),
      "revoked device",
    );
  }
  return [
    "gram: register business server device v1",
    "v: 1",
    "server: " + input.domain,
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
    "Signing this message links the business server device above to your account. It does not move funds or authorize any transaction.",
  ].join("\n");
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildBusinessDevicesRevokeAllText(input: {
  domain: string;
  appId: string;
  ownerAccount: string;
  devices: readonly BusinessDevicePair[];
  nonce: string;
  expiresAt: string;
}): string {
  requireValid(SERVER.test(input.domain), "server");
  requireValid(APP_ID.test(input.appId), "appId");
  requireValid(ACCOUNT.test(input.ownerAccount), "ownerAccount");
  requireValid(NONCE.test(input.nonce), "nonce");
  requireValid(validTimestamp(input.expiresAt), "expiresAt");
  requireValid(
    input.devices.every(validDevice) && new Set(input.devices.map((d) => d.deviceId)).size === input.devices.length,
    "devices",
  );
  const pairs = input.devices
    .map((d) => [d.deviceId, d.deviceSigningKeyHex] as const)
    .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
  const devicesHash = createHash("sha256").update(JSON.stringify(pairs), "utf8").digest("base64url");
  return JSON.stringify([
    "gram/business-devices/revoke-all/v1",
    input.domain,
    "hedera:mainnet",
    input.appId,
    input.ownerAccount,
    devicesHash,
    input.nonce,
    input.expiresAt,
  ]);
}
