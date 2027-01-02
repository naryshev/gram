export const EMBED_CHAT_PATHS = new Set([
  "/embed/chat",
  "/embed/chat/",
  "/embed-chat.html",
  "/embed-chat.html/",
]);

export const FRAME_ANCESTORS_NONE = "frame-ancestors 'none'";
export const DEFAULT_EMBED_ORIGINS_API = "https://gram-api-production.up.railway.app";

const DAPP_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;

export type EmbedOriginsResponse = {
  dappId: string;
  status: "approved";
  origins: string[];
  updatedAt: string;
};

export function isEmbedChatPath(pathname: string): boolean {
  return EMBED_CHAT_PATHS.has(pathname);
}

export function embedChatEnabled(flag: string | undefined): boolean {
  return flag === "1" || flag === "true";
}

export function isExactHttpsOrigin(value: string): boolean {
  if (!value || value.includes("*") || value.includes("'") || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value;
  } catch {
    return false;
  }
}

export function parseEmbedOriginsBody(value: unknown, dappId: string): string[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length !== 4) return null;
  if (body.dappId !== dappId || body.status !== "approved") return null;
  if (typeof body.updatedAt !== "string" || body.updatedAt.length === 0) return null;
  if (!Array.isArray(body.origins) || body.origins.length === 0) return null;
  const origins: string[] = [];
  for (const origin of body.origins) {
    if (typeof origin !== "string" || !isExactHttpsOrigin(origin)) return null;
    origins.push(origin);
  }
  return origins;
}

export function frameAncestorsDirective(origins: string[] | null): string {
  if (!origins || origins.length === 0) return FRAME_ANCESTORS_NONE;
  if (origins.some((origin) => !isExactHttpsOrigin(origin))) return FRAME_ANCESTORS_NONE;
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

export async function resolveEmbedFrameAncestors(input: {
  url: URL;
  enabled: boolean;
  apiBase: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  if (!input.enabled) return FRAME_ANCESTORS_NONE;
  const dappId = dappIdFromRequest(input.url);
  if (!dappId) return FRAME_ANCESTORS_NONE;
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const endpoint = `${input.apiBase.replace(/\/+$/, "")}/v1/apps/${encodeURIComponent(dappId)}/embed-origins`;
    const response = await fetchImpl(endpoint, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (response.status !== 200) return FRAME_ANCESTORS_NONE;
    const body: unknown = await response.json();
    return frameAncestorsDirective(parseEmbedOriginsBody(body, dappId));
  } catch {
    return FRAME_ANCESTORS_NONE;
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
