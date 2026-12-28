import { DEVICE_LABEL_MAX } from "@gram/api-client";

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6 = /(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}/g;

const CITY_HEADERS = [
  "cf-ipcity",
  "x-vercel-ip-city",
  "cloudfront-viewer-city",
  "x-appengine-city",
  "x-geo-city",
] as const;

const COUNTRY_HEADERS = [
  "cf-ipcountry",
  "x-vercel-ip-country",
  "cloudfront-viewer-country",
  "x-appengine-country",
  "x-geo-country",
] as const;

export type DeviceLabelHeaders = Record<string, string | string[] | undefined>;

function firstHeader(headers: DeviceLabelHeaders | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) out += ch;
  }
  return out;
}

function looksLikeIp(value: string): boolean {
  const trimmed = value.trim();
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) return true;
  if (trimmed.includes(":") && /^[0-9a-fA-F:.]+$/.test(trimmed) && trimmed.split(":").length >= 3) {
    return true;
  }
  return false;
}

export function sanitizeDeviceLabel(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const decoded = stripControlChars(safeDecode(String(value))).replace(/\s+/g, " ").trim();
  if (decoded.length === 0 || looksLikeIp(decoded)) return null;
  let next = decoded.replace(IPV4, " ").replace(IPV6, " ").replace(/\s+/g, " ").trim();
  if (next.length === 0 || looksLikeIp(next)) return null;
  if (next.length > DEVICE_LABEL_MAX) next = next.slice(0, DEVICE_LABEL_MAX).trim();
  return next.length > 0 ? next : null;
}

function sanitizeGeoPart(value: string | undefined, max: number): string | null {
  if (!value) return null;
  const cleaned = sanitizeDeviceLabel(value);
  if (!cleaned) return null;
  if (cleaned.length > max) return cleaned.slice(0, max).trim() || null;
  return cleaned;
}

function coarseBrowser(userAgent: string): string | null {
  if (/Edg(?:e|A|iOS)?\//i.test(userAgent) || /\bEdg\//i.test(userAgent)) return "Edge";
  if (/OPR\/|Opera/i.test(userAgent)) return "Opera";
  if (/Firefox\/|FxiOS\//i.test(userAgent)) return "Firefox";
  if (/Chrome\/|CriOS\//i.test(userAgent)) return "Chrome";
  if (/Safari\//i.test(userAgent) && !/Chrome\/|CriOS\/|Chromium\//i.test(userAgent)) return "Safari";
  return null;
}

function coarseOs(userAgent: string): string | null {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "iOS";
  if (/Android/i.test(userAgent)) return "Android";
  if (/Windows/i.test(userAgent)) return "Windows";
  if (/Mac OS X|Macintosh/i.test(userAgent)) return "macOS";
  if (/CrOS/i.test(userAgent)) return "Chrome OS";
  if (/Linux/i.test(userAgent)) return "Linux";
  return null;
}

export function deriveDeviceLabelFromRequest(headers: DeviceLabelHeaders | undefined): string | null {
  const rawUa = firstHeader(headers, "user-agent");
  const userAgent = rawUa ? stripControlChars(safeDecode(rawUa)).slice(0, 512) : "";
  const browser = userAgent ? coarseBrowser(userAgent) : null;
  const os = userAgent ? coarseOs(userAgent) : null;
  const client = browser && os ? `${browser} on ${os}` : browser ?? os;

  let city: string | null = null;
  for (const name of CITY_HEADERS) {
    city = sanitizeGeoPart(firstHeader(headers, name), 40);
    if (city) break;
  }
  let country: string | null = null;
  for (const name of COUNTRY_HEADERS) {
    const raw = sanitizeGeoPart(firstHeader(headers, name), 8);
    if (raw) {
      country = raw.toUpperCase();
      break;
    }
  }

  const geo = city && country ? `${city}, ${country}` : city ?? country;
  if (client && geo) return sanitizeDeviceLabel(`${client} · ${geo}`);
  return sanitizeDeviceLabel(client ?? geo);
}

export function resolveDeviceLabel(input: {
  clientLabel?: string | null;
  storedLabel?: string | null;
  headers?: DeviceLabelHeaders;
}): string | null {
  return (
    sanitizeDeviceLabel(input.clientLabel) ??
    sanitizeDeviceLabel(input.storedLabel) ??
    deriveDeviceLabelFromRequest(input.headers)
  );
}
