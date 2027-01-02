import {
  EMBED_HOST_HIDDEN_ERRORS,
  hostMayReceive,
  isEmbedDappId,
  parseHostMessage,
  parseWidgetEvent,
  type HostMessage,
  type WidgetEvent,
} from "@gram/protocol";
import { mergeAllowedOrigins, parseEmbedOriginsBody } from "../../../embed-chat-csp.js";

/** v1 allows no wallet-browser origins. Every ancestor must equal the pinned host. */
export const EMBED_NESTED_ORIGINS: readonly string[] = [];
export const EMBED_PRE_PIN_BUFFER_MAX = 8;

export type HostGuard = {
  inert: boolean;
  consented: boolean;
  hostOrigin: string | null;
  pinHost(): boolean;
  handle(event: MessageEvent): HostMessage | null;
  post(event: WidgetEvent): void;
  setConsented(value: boolean): void;
  refreshOrigins(next: string[] | null): void;
};

function ancestorEntries(win: Window): string[] | null {
  const ancestors = (win.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
  if (!ancestors) return null;
  const entries: string[] = [];
  for (let i = 0; i < ancestors.length; i++) entries.push(ancestors[i] ?? "");
  return entries;
}

export function parentHostOrigin(win: Window): string | null {
  const ancestors = ancestorEntries(win);
  if (ancestors) return ancestors[0] || null;
  try {
    if (!win.document.referrer) return null;
    return new URL(win.document.referrer).origin;
  } catch {
    return null;
  }
}

export function ancestorChainAllows(win: Window, pinnedHost: string): boolean {
  if (win === win.parent) return false;
  const ancestors = ancestorEntries(win);
  if (ancestors) {
    if (ancestors.length === 0) return false;
    if (ancestors[0] !== pinnedHost) return false;
    for (const entry of ancestors) {
      if (!entry || entry === "null" || entry !== pinnedHost) return false;
    }
    return true;
  }
  try {
    if (!win.document.referrer) return false;
    return new URL(win.document.referrer).origin === pinnedHost;
  } catch {
    return false;
  }
}

export function parseEmbedChatQuery(search: string): string | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const keys = [...params.keys()];
  if (keys.length !== 2 || params.get("v") !== "1") return null;
  if (keys.some((key) => key !== "app" && key !== "v")) return null;
  const app = params.get("app") ?? "";
  return isEmbedDappId(app) ? app : null;
}

export type EmbedOriginsFetch =
  | { kind: "approved"; origins: string[] }
  | { kind: "fallback" }
  | { kind: "rejected" };

export async function fetchEmbedOriginsDetailed(
  apiBase: string,
  dappId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<EmbedOriginsFetch> {
  try {
    const response = await fetchImpl(
      `${apiBase.replace(/\/+$/, "")}/v1/apps/${encodeURIComponent(dappId)}/embed-origins`,
      {
        method: "GET",
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(2_000),
      },
    );
    if (response.status === 404) return { kind: "fallback" };
    if (response.status !== 200) return { kind: "fallback" };
    const body: unknown = await response.json();
    const origins = parseEmbedOriginsBody(body, dappId);
    return origins ? { kind: "approved", origins } : { kind: "rejected" };
  } catch {
    return { kind: "fallback" };
  }
}

export async function fetchEmbedOrigins(
  apiBase: string,
  dappId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[] | null> {
  const result = await fetchEmbedOriginsDetailed(apiBase, dappId, fetchImpl);
  return result.kind === "approved" ? result.origins : null;
}

export function originsFromRegistry(
  result: EmbedOriginsFetch,
  devOrigins: readonly string[],
): string[] {
  if (result.kind === "rejected") return [];
  if (result.kind === "approved") return mergeAllowedOrigins(result.origins, devOrigins);
  return [...devOrigins];
}

export function openEmbedPopup(url: string, win: Window = window): Window | null {
  try {
    return win.open(url, "_blank", "noopener,noreferrer");
  } catch {
    return null;
  }
}

export function createHostGuard(input: {
  win: Window;
  origins: string[];
  log?: (code: "APP_NOT_APPROVED" | "ORIGIN_NOT_ALLOWED" | "BAD_MESSAGE") => void;
  onInert?: () => void;
}): HostGuard {
  const log = input.log ?? ((code) => console.info(code));
  let origins = input.origins;
  let inert = origins.length === 0;
  let consented = false;
  let hostOrigin: string | null = null;
  if (inert) {
    log("APP_NOT_APPROVED");
    input.onInert?.();
  }

  const goInert = (code: "APP_NOT_APPROVED" | "ORIGIN_NOT_ALLOWED" | "BAD_MESSAGE") => {
    if (inert) return;
    inert = true;
    log(code);
    input.onInert?.();
  };

  return {
    get inert() {
      return inert;
    },
    get consented() {
      return consented;
    },
    get hostOrigin() {
      return hostOrigin;
    },
    setConsented(value: boolean) {
      consented = value;
    },
    pinHost() {
      if (inert || hostOrigin) return hostOrigin !== null;
      if (input.win === input.win.parent) {
        goInert("ORIGIN_NOT_ALLOWED");
        return false;
      }
      const candidate = parentHostOrigin(input.win);
      if (!candidate || !origins.includes(candidate) || !ancestorChainAllows(input.win, candidate)) {
        goInert(candidate ? "ORIGIN_NOT_ALLOWED" : "APP_NOT_APPROVED");
        return false;
      }
      hostOrigin = candidate;
      return true;
    },
    handle(event: MessageEvent): HostMessage | null {
      if (inert) return null;
      if (event.source !== input.win.parent) return null;
      if (!hostOrigin) return null;
      if (event.origin !== hostOrigin) {
        goInert("ORIGIN_NOT_ALLOWED");
        return null;
      }
      if (!ancestorChainAllows(input.win, hostOrigin)) {
        goInert("ORIGIN_NOT_ALLOWED");
        return null;
      }
      const parsed = parseHostMessage(event.data);
      if (!parsed) {
        this.post({ gram: "embed", v: 1, type: "error", code: "BAD_MESSAGE" });
        return null;
      }
      return parsed;
    },
    refreshOrigins(next: string[] | null) {
      if (!next || next.length === 0 || (hostOrigin && !next.includes(hostOrigin))) {
        goInert(next && next.length > 0 ? "ORIGIN_NOT_ALLOWED" : "APP_NOT_APPROVED");
        return;
      }
      origins = next;
    },
    post(event: WidgetEvent) {
      if (inert || !hostOrigin) return;
      const parsed = parseWidgetEvent(event);
      if (!parsed) return;
      if (parsed.type === "error" && EMBED_HOST_HIDDEN_ERRORS.has(parsed.code)) {
        log(parsed.code === "APP_NOT_APPROVED" ? "APP_NOT_APPROVED" : "ORIGIN_NOT_ALLOWED");
        return;
      }
      if (!hostMayReceive(parsed, consented)) return;
      input.win.parent.postMessage(parsed, hostOrigin);
    },
  };
}
