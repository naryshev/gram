import { MAX_DEVICES_PER_ACCOUNT } from "@gram/protocol";
import type { VerifiedBinding } from "./directory.js";

export interface DeviceRow {
  deviceId: string;
  deviceSigningKeyHex: string;
  inboxTopic: string;
  linkedAt: string;
  current: boolean;
  deviceLabel?: string;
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

export function detectBrowserOsLabel(userAgent = globalThis.navigator?.userAgent ?? ""): string {
  const ua = userAgent || "";
  const browser = detectBrowser(ua);
  const os = detectOs(ua);
  if (browser && os) return `${browser} on ${os}`;
  if (os === "iPhone" || os === "iPad" || os === "Android") {
    return browser ? `${browser} on ${os}` : os;
  }
  return "Desktop browser";
}

function detectBrowser(ua: string): string | null {
  if (/Edg\//.test(ua)) return "Edge";
  if (/Firefox\//.test(ua) || /FxiOS\//.test(ua)) return "Firefox";
  if (/CriOS\//.test(ua) || (/Chrome\//.test(ua) && !/Edg\//.test(ua))) return "Chrome";
  if (
    /Safari\//.test(ua) &&
    !/Chrome\//.test(ua) &&
    !/CriOS\//.test(ua) &&
    !/Chromium\//.test(ua)
  ) {
    return "Safari";
  }
  return null;
}

function detectOs(ua: string): string | null {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return null;
}

export function timezoneRegionLabel(
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  const zone = timeZone.trim();
  if (!zone) return "";
  const city = zone.split("/").pop() ?? zone;
  return city.replace(/_/g, " ");
}

export function currentDeviceLabel(
  options: { userAgent?: string; timeZone?: string } = {},
): string {
  const browserOs = detectBrowserOsLabel(options.userAgent);
  const region = timezoneRegionLabel(options.timeZone);
  return region ? `${browserOs} · ${region}` : browserOs;
}

export function readServerDeviceLabel(source: object | null | undefined): string | undefined {
  if (!source) return undefined;
  const record = source as { deviceLabel?: unknown; label?: unknown };
  for (const value of [record.deviceLabel, record.label]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function deviceDisplayName(input: {
  current: boolean;
  deviceId: string;
  deviceLabel?: string;
  userAgent?: string;
  timeZone?: string;
}): string {
  const stored = input.deviceLabel?.trim();
  if (stored) return stored;
  if (input.current) {
    return currentDeviceLabel({ userAgent: input.userAgent, timeZone: input.timeZone });
  }
  return "Linked device";
}

export function shortenDeviceId(deviceId: string): string {
  const value = deviceId.trim();
  if (value.length <= 8) return value;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function parseLinkedAt(linkedAt: string): Date | null {
  const consensus = linkedAt.trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (consensus) {
    const seconds = Number(consensus[1]);
    if (!Number.isFinite(seconds)) return null;
    return new Date(seconds * 1000);
  }
  const parsed = Date.parse(linkedAt);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

export function formatLinkedDate(linkedAt: string): string {
  const date = parseLinkedAt(linkedAt);
  if (!date) return "Linked recently";
  const formatted = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
  return `Linked ${formatted}`;
}
