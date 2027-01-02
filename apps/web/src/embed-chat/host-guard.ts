import {
  EMBED_HOST_HIDDEN_ERRORS,
  hostMayReceive,
  isEmbedDappId,
  parseHostMessage,
  parseWidgetEvent,
  type HostMessage,
  type WidgetEvent,
} from "@gram/protocol";

export type EmbedOriginsLookup = {
  dappId: string;
  origins: string[];
};

export type HostGuard = {
  inert: boolean;
  consented: boolean;
  hostOrigin: string | null;
  handle(event: MessageEvent): HostMessage | null;
  post(event: WidgetEvent): void;
  setConsented(value: boolean): void;
};

function ancestorOrigin(win: Window): string | null {
  const ancestors = (win.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
  if (!ancestors || ancestors.length === 0) return null;
  const first = ancestors[0];
  if (!first || first === "null") return null;
  return first;
}

export function parseEmbedChatQuery(search: string): string | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const keys = [...params.keys()];
  if (keys.length !== 2 || params.get("v") !== "1") return null;
  if (keys.some((key) => key !== "app" && key !== "v")) return null;
  const app = params.get("app") ?? "";
  return isEmbedDappId(app) ? app : null;
}

export async function fetchEmbedOrigins(
  apiBase: string,
  dappId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[] | null> {
  try {
    const response = await fetchImpl(
      `${apiBase.replace(/\/+$/, "")}/v1/apps/${encodeURIComponent(dappId)}/embed-origins`,
      { method: "GET", headers: { accept: "application/json" } },
    );
    if (response.status !== 200) return null;
    const body = (await response.json()) as {
      dappId?: unknown;
      status?: unknown;
      origins?: unknown;
      updatedAt?: unknown;
    };
    if (body.dappId !== dappId || body.status !== "approved" || typeof body.updatedAt !== "string") {
      return null;
    }
    if (!Array.isArray(body.origins) || body.origins.length === 0) return null;
    const origins: string[] = [];
    for (const origin of body.origins) {
      if (typeof origin !== "string") return null;
      try {
        const url = new URL(origin);
        if (url.protocol !== "https:" || url.origin !== origin) return null;
      } catch {
        return null;
      }
      origins.push(origin);
    }
    return origins;
  } catch {
    return null;
  }
}

export function createHostGuard(input: {
  win: Window;
  origins: string[];
  log?: (code: "APP_NOT_APPROVED" | "ORIGIN_NOT_ALLOWED" | "BAD_MESSAGE") => void;
}): HostGuard {
  const log = input.log ?? ((code) => console.info(code));
  let inert = input.origins.length === 0;
  let consented = false;
  let hostOrigin: string | null = null;
  if (inert) log("APP_NOT_APPROVED");

  const goInert = (code: "APP_NOT_APPROVED" | "ORIGIN_NOT_ALLOWED" | "BAD_MESSAGE") => {
    inert = true;
    log(code);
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
    handle(event: MessageEvent): HostMessage | null {
      if (inert) return null;
      if (event.source !== input.win.parent) {
        goInert("ORIGIN_NOT_ALLOWED");
        return null;
      }
      const parsed = parseHostMessage(event.data);
      if (!parsed) {
        if (!hostOrigin) return null;
        this.post({ gram: "embed", v: 1, type: "error", code: "BAD_MESSAGE" });
        return null;
      }
      if (!hostOrigin) {
        if (!input.origins.includes(event.origin)) {
          goInert("ORIGIN_NOT_ALLOWED");
          return null;
        }
        const ancestor = ancestorOrigin(input.win);
        if (ancestor && ancestor !== event.origin) {
          goInert("ORIGIN_NOT_ALLOWED");
          return null;
        }
        hostOrigin = event.origin;
        return parsed;
      }
      if (event.origin !== hostOrigin) {
        goInert("ORIGIN_NOT_ALLOWED");
        return null;
      }
      return parsed;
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
