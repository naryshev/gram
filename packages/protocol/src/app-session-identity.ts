import { isHederaId } from "./bytes.js";
import { ProtocolError } from "./errors.js";

/** Notify/messaging AppId. Same regex as the locked messaging contract. */
export const APP_ID = /^dapp_[0-9a-f]{32}$/;
export const SESSION_ID = /^[0-9a-f]{16}$/;
const ACCOUNT = /^0\.0\.(0|[1-9][0-9]*)$/;

const INT64_MAX = 9223372036854775807n;

const DEVICE_IDENTITY =
  /^hedera:(mainnet|testnet|previewnet):(0\.0\.(?:0|[1-9][0-9]*))\/dev:([0-9a-f]{16})$/;
const SESSION_IDENTITY =
  /^hedera:mainnet:(0\.0\.(?:0|[1-9][0-9]*))\/ses:(dapp_[0-9a-f]{32}):([0-9a-f]{16})$/;
const SESSION_CREDENTIAL = /^\/ses:(dapp_[0-9a-f]{32}):([0-9a-f]{16})$/;

export interface AppSessionCredential {
  dappId: string;
  sessionId: string;
}

export interface AppSessionIdentity extends AppSessionCredential {
  network: "mainnet";
  account: string;
}

export interface DeviceIdentity {
  network: "mainnet" | "testnet" | "previewnet";
  account: string;
  deviceId: string;
}

export function isAppSessionAccount(account: string): boolean {
  if (!ACCOUNT.test(account) || !isHederaId(account)) return false;
  const num = account.slice(4);
  return num.length <= 19 && BigInt(num) <= INT64_MAX;
}

export function isAppId(value: string): boolean {
  return APP_ID.test(value);
}

export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

/** `/ses:<dappId>:<sessionId>`. Throws {@link ProtocolError} when either id is not canonical. */
export function encodeAppSessionCredential(dappId: string, sessionId: string): string {
  if (!isAppId(dappId) || !isSessionId(sessionId)) {
    throw new ProtocolError("malformed", "app-session credential ids are not canonical");
  }
  return `/ses:${dappId}:${sessionId}`;
}

export function parseAppSessionCredential(credential: string): AppSessionCredential | null {
  if (typeof credential !== "string") return null;
  const match = SESSION_CREDENTIAL.exec(credential);
  const dappId = match?.[1];
  const sessionId = match?.[2];
  if (!dappId || !sessionId) return null;
  if (encodeAppSessionCredential(dappId, sessionId) !== credential) return null;
  return { dappId, sessionId };
}

/** `hedera:mainnet:<account>/ses:<dappId>:<sessionId>`. */
export function encodeAppSessionIdentity(input: AppSessionIdentity): string {
  if (input.network !== "mainnet" || !isAppSessionAccount(input.account)) {
    throw new ProtocolError("malformed", "app-session identity network/account is not canonical");
  }
  return `hedera:mainnet:${input.account}${encodeAppSessionCredential(input.dappId, input.sessionId)}`;
}

export function parseAppSessionIdentity(identity: string): AppSessionIdentity | null {
  if (typeof identity !== "string") return null;
  const match = SESSION_IDENTITY.exec(identity);
  const account = match?.[1];
  const dappId = match?.[2];
  const sessionId = match?.[3];
  if (!account || !dappId || !sessionId || !isAppSessionAccount(account)) return null;
  const parsed: AppSessionIdentity = {
    network: "mainnet",
    account,
    dappId,
    sessionId,
  };
  if (encodeAppSessionIdentity(parsed) !== identity) return null;
  return parsed;
}

/** Existing `/dev:` identity. Used by the leaf-extension validator; does not change `parseGramIdentity`. */
export function parseDeviceIdentity(identity: string): DeviceIdentity | null {
  if (typeof identity !== "string") return null;
  const match = DEVICE_IDENTITY.exec(identity);
  const network = match?.[1];
  const account = match?.[2];
  const deviceId = match?.[3];
  if (
    (network !== "mainnet" && network !== "testnet" && network !== "previewnet") ||
    !account ||
    !deviceId ||
    !isAppSessionAccount(account)
  ) {
    return null;
  }
  if (`hedera:${network}:${account}/dev:${deviceId}` !== identity) return null;
  return { network, account, deviceId };
}
