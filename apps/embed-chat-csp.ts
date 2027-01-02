export const EMBED_CHAT_PATHS = new Set([
  "/embed/chat",
  "/embed/chat/",
  "/embed-chat.html",
  "/embed-chat.html/",
]);

export const FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";
export const DEFAULT_EMBED_ORIGINS_API = "https://gram-api-production.up.railway.app";
export const EMBED_ORIGINS_TIMEOUT_MS = 2_000;
export const EMBED_ORIGINS_MAX = 10;

const DAPP_ID = /^dapp_[0-9a-f]{32}$/;
const REGISTRY_ORIGIN =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::([1-9][0-9]{0,4}))?$/;
const DEV_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function isEmbedChatPath(pathname: string): boolean {
  return EMBED_CHAT_PATHS.has(pathname);
}

export function messagingAppsEnabled(flag: string | undefined): boolean {
  return flag === "1" || flag === "true";
}

export function isProductionDeploy(env: {
  VERCEL_ENV?: string;
  NODE_ENV?: string;
}): boolean {
  if (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development") return false;
  if (env.VERCEL_ENV) return true;
  return env.NODE_ENV !== "development";
}

export function isEmbedMiddlewareHost(host: string): boolean {
  const hostname = host.split(":")[0]?.toLowerCase() ?? "";
  if (hostname === "app.usegram.app" || hostname === "www.app.usegram.app") return true;
  return hostname.endsWith(".vercel.app");
}

export function isExactHttpsOrigin(value: string): boolean {
  if (!value || value.includes("*") || value.includes("'") || /\s/.test(value)) return false;
  const match = REGISTRY_ORIGIN.exec(value);
  if (!match) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.origin !== value) return false;
    if (IPV4.test(url.hostname) || url.hostname.includes(":")) return false;
    if (match[1] === "443") return false;
    if (match[1] && Number(match[1]) > 65535) return false;
    return url.hostname === url.hostname.toLowerCase();
  } catch {
    return false;
  }
}

export function isDevHttpOrigin(value: string): boolean {
  if (!DEV_ORIGIN.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function parseDevOrigins(
  raw: string | undefined,
  env: { VERCEL_ENV?: string; NODE_ENV?: string },
): string[] {
  if (!raw || isProductionDeploy(env)) return [];
  const origins: string[] = [];
  for (const part of raw.split(",")) {
    const origin = part.trim();
    if (!origin) continue;
    if (!isDevHttpOrigin(origin)) return [];
    origins.push(origin);
  }
  if (origins.length > EMBED_ORIGINS_MAX) return [];
  return origins;
}

export function parseEmbedOriginsBody(value: unknown, dappId: string): string[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length !== 4) return null;
  if (body.dappId !== dappId || body.status !== "approved") return null;
  if (typeof body.updatedAt !== "string" || body.updatedAt.length === 0) return null;
  if (!Array.isArray(body.origins) || body.origins.length === 0 || body.origins.length > EMBED_ORIGINS_MAX) {
    return null;
  }
  const origins: string[] = [];
  for (const origin of body.origins) {
    if (typeof origin !== "string" || !isExactHttpsOrigin(origin)) return null;
    origins.push(origin);
  }
  return origins;
}

export function frameAncestorsDirective(origins: string[] | null): string {
  if (!origins || origins.length === 0) return FRAME_ANCESTORS_NONE;
  if (origins.some((origin) => !isExactHttpsOrigin(origin) && !isDevHttpOrigin(origin))) {
    return FRAME_ANCESTORS_NONE;
  }
  return `frame-ancestors ${origins.join(" ")}`;
}

export function dappIdFromRequest(url: URL): string | null {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 2 || !url.searchParams.has("app") || url.searchParams.get("v") !== "1") {
    return null;
  }
  if (keys.some((key) => key !== "app" && key !== "v")) return null;
  const app = url.searchParams.get("app") ?? "";
  return DAPP_ID.test(app) ? app : null;
}

export function mergeAllowedOrigins(
  registry: string[] | null,
  devOrigins: readonly string[] = [],
): string[] {
  const merged: string[] = [];
  for (const origin of [...(registry ?? []), ...devOrigins]) {
    if (!merged.includes(origin)) merged.push(origin);
  }
  return merged;
}

export async function resolveEmbedFrameAncestors(input: {
  url: URL;
  enabled: boolean;
  apiBase: string;
  fetchImpl?: typeof fetch;
  devOrigins?: string[];
  timeoutMs?: number;
}): Promise<string> {
  if (!input.enabled) return FRAME_ANCESTORS_NONE;
  const dappId = dappIdFromRequest(input.url);
  if (!dappId) return FRAME_ANCESTORS_NONE;
  const devOrigins = input.devOrigins ?? [];
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? EMBED_ORIGINS_TIMEOUT_MS;
  try {
    const endpoint = `${input.apiBase.replace(/\/+$/, "")}/v1/apps/${encodeURIComponent(dappId)}/embed-origins`;
    const response = await fetchImpl(endpoint, {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 404) {
      return frameAncestorsDirective(mergeAllowedOrigins(null, devOrigins));
    }
    if (response.status !== 200) {
      return frameAncestorsDirective(devOrigins.length > 0 ? [...devOrigins] : null);
    }
    const body: unknown = await response.json();
    const origins = parseEmbedOriginsBody(body, dappId);
    if (!origins) return FRAME_ANCESTORS_NONE;
    return frameAncestorsDirective(mergeAllowedOrigins(origins, devOrigins));
  } catch {
    return frameAncestorsDirective(devOrigins.length > 0 ? [...devOrigins] : null);
  }
}

export function embedChatCsp(baseCsp: string, frameAncestors: string): string {
  const without = baseCsp
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith("frame-ancestors"));
  without.push(frameAncestors);
  return without.join("; ");
}
