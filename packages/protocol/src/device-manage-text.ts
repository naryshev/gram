import { isHederaId, parseTimestampMs } from "./bytes.js";
import { isWalletSignText } from "./sign-headers.js";

export const MANAGE_DEVICES_HEADER = "gram: manage devices v: 1";
export const MANAGE_DEVICES_DISCLAIMER =
  "Signing this message lets Gram list devices of this account. It does not move funds.";
export const DEVICE_RESET_HEADER = "Gram: reset this device";

const NONCE = /^[0-9a-f]{32}$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;

export interface ManageDevicesListFields {
  account: string;
  nonce: string;
  expiresAt: string;
}

export interface DeviceResetFields {
  account: string;
  deviceId?: string;
  previousDevice:
    | { kind: "unspecified" }
    | { kind: "none" }
    | { kind: "revoke"; deviceId: string };
  issuedAt: string;
  nonce: string;
}

function field(line: string | undefined, name: string): string | null {
  if (line === undefined) return null;
  const prefix = `${name}: `;
  if (!line.startsWith(prefix)) return null;
  const value = line.slice(prefix.length);
  return value.length === 0 ? null : value;
}

export function buildManageDevicesListText(input: ManageDevicesListFields): string {
  if (!isHederaId(input.account) || !NONCE.test(input.nonce) || parseTimestampMs(input.expiresAt) === null) {
    throw new Error("manage-devices list challenge is not canonical");
  }
  return [
    MANAGE_DEVICES_HEADER,
    "network: mainnet",
    `account: ${input.account}`,
    "action: list",
    "device-id: -",
    `nonce: ${input.nonce}`,
    `expires-at: ${input.expiresAt}`,
    "",
    MANAGE_DEVICES_DISCLAIMER,
  ].join("\n");
}

export function parseManageDevicesListText(text: string): ManageDevicesListFields | null {
  if (!isWalletSignText(text) || text.endsWith("\n")) return null;
  const lines = text.split("\n");
  if (lines.length !== 9) return null;
  if (lines[0] !== MANAGE_DEVICES_HEADER || lines[1] !== "network: mainnet") return null;
  if (lines[3] !== "action: list" || lines[4] !== "device-id: -") return null;
  if (lines[7] !== "" || lines[8] !== MANAGE_DEVICES_DISCLAIMER) return null;
  const account = field(lines[2], "account");
  const nonce = field(lines[5], "nonce");
  const expiresAt = field(lines[6], "expires-at");
  if (!account || !nonce || !expiresAt) return null;
  if (!isHederaId(account) || !NONCE.test(nonce) || parseTimestampMs(expiresAt) === null) return null;
  const parsed = { account, nonce, expiresAt };
  if (buildManageDevicesListText(parsed) !== text) return null;
  return parsed;
}

export function buildDeviceResetText(input: DeviceResetFields): string {
  if (!isHederaId(input.account) || !NONCE.test(input.nonce) || parseTimestampMs(input.issuedAt) === null) {
    throw new Error("device reset text is not canonical");
  }
  if (input.deviceId !== undefined && !DEVICE_ID.test(input.deviceId)) {
    throw new Error("device reset text is not canonical");
  }
  if (input.previousDevice.kind === "revoke" && !DEVICE_ID.test(input.previousDevice.deviceId)) {
    throw new Error("device reset text is not canonical");
  }
  const previous =
    input.previousDevice.kind === "unspecified"
      ? []
      : input.previousDevice.kind === "none"
        ? ["Previous device: none / register a new device without revoking any device"]
        : ["Previous device to revoke: " + input.previousDevice.deviceId];
  return [
    DEVICE_RESET_HEADER,
    "Network: mainnet",
    "Account: " + input.account,
    ...(input.deviceId ? ["Device: " + input.deviceId] : []),
    ...previous,
    "This device will lose access to past encrypted messages and must be linked again.",
    "You must add this device back to your groups. Past messages won't be readable on it.",
    "Issued at: " + input.issuedAt,
    "Nonce: " + input.nonce,
  ].join("\n");
}

export function parseDeviceResetText(text: string): DeviceResetFields | null {
  if (!isWalletSignText(text) || text.endsWith("\n")) return null;
  const lines = text.split("\n");
  if (lines[0] !== DEVICE_RESET_HEADER || lines[1] !== "Network: mainnet") return null;
  const account = field(lines[2], "Account");
  if (!account || !isHederaId(account)) return null;
  let index = 3;
  let deviceId: string | undefined;
  if (lines[index]?.startsWith("Device: ")) {
    deviceId = lines[index]!.slice("Device: ".length);
    if (!DEVICE_ID.test(deviceId)) return null;
    index += 1;
  }
  let previousDevice: DeviceResetFields["previousDevice"] = { kind: "unspecified" };
  if (lines[index] === "Previous device: none / register a new device without revoking any device") {
    previousDevice = { kind: "none" };
    index += 1;
  } else if (lines[index]?.startsWith("Previous device to revoke: ")) {
    const revokeId = lines[index]!.slice("Previous device to revoke: ".length);
    if (!DEVICE_ID.test(revokeId)) return null;
    previousDevice = { kind: "revoke", deviceId: revokeId };
    index += 1;
  }
  if (lines[index] !== "This device will lose access to past encrypted messages and must be linked again.") return null;
  if (lines[index + 1] !== "You must add this device back to your groups. Past messages won't be readable on it.") {
    return null;
  }
  const issuedAt = field(lines[index + 2], "Issued at");
  const nonce = field(lines[index + 3], "Nonce");
  if (!issuedAt || !nonce || lines.length !== index + 4) return null;
  const parsed: DeviceResetFields = { account, deviceId, previousDevice, issuedAt, nonce };
  try {
    if (buildDeviceResetText(parsed) !== text) return null;
  } catch {
    return null;
  }
  return parsed;
}
