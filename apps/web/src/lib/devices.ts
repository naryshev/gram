import { MAX_DEVICES_PER_ACCOUNT } from "@gram/protocol";
import type { VerifiedBinding } from "./directory.js";

export interface DeviceRow {
  deviceId: string;
  deviceSigningKeyHex: string;
  inboxTopic: string;
  linkedAt: string;
  current: boolean;
}

export function activeBindingsForAccount(
  bindings: VerifiedBinding[],
  revoked: Set<string>,
  account: string,
): VerifiedBinding[] {
  const latest = new Map<string, VerifiedBinding>();
  for (const binding of bindings) {
    if (binding.account !== account) continue;
    if (revoked.has(`${binding.account}/${binding.deviceId}`)) continue;
    latest.set(binding.deviceId, binding);
  }
  return [...latest.values()];
}

export function deviceRows(
  bindings: VerifiedBinding[],
  revoked: Set<string>,
  account: string,
  currentDeviceId: string | null,
): DeviceRow[] {
  return activeBindingsForAccount(bindings, revoked, account).map((binding) => ({
    deviceId: binding.deviceId,
    deviceSigningKeyHex: binding.deviceSigningKeyHex,
    inboxTopic: binding.inboxTopic,
    linkedAt: binding.consensusTimestamp,
    current: binding.deviceId === currentDeviceId,
  }));
}

export function wouldExceedDeviceCap(activeCount: number, alreadyActive: boolean): boolean {
  return !alreadyActive && activeCount >= MAX_DEVICES_PER_ACCOUNT;
}
