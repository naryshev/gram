import { isFramedWindow } from "../lib/framed-window.js";

export const UNKNOWN_APP_LABEL = "unknown app";

type AncestorLocation = Location & { ancestorOrigins?: DOMStringList };

function usableOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return null;
  return trimmed;
}

/** http(s) origins can be used as a postMessage targetOrigin. */
export function isHttpOrigin(origin: string | null | undefined): boolean {
  return Boolean(origin && /^https?:\/\/[^/\s]+$/i.test(origin));
}

export function ancestorOriginChain(win: Window = window): string[] {
  const ancestors = (win.location as AncestorLocation).ancestorOrigins;
  if (!ancestors || ancestors.length === 0) return [];
  const chain: string[] = [];
  for (let i = 0; i < ancestors.length; i++) {
    const value = ancestors[i];
    if (typeof value === "string" && value.length > 0) chain.push(value);
  }
  return chain;
}

function referrerOrigin(win: Window): string | null {
  try {
    if (!win.document.referrer) return null;
    const referrer = new URL(win.document.referrer);
    if (referrer.protocol === "about:" || referrer.protocol === "data:") return null;
    if (referrer.origin && referrer.origin !== "null") return usableOrigin(referrer.origin);
    // Custom schemes can report origin "null". Only rebuild an origin when a host exists.
    if (!referrer.host) return null;
    return usableOrigin(`${referrer.protocol}//${referrer.host}`);
  } catch {
    return null;
  }
}

/**
 * Best-effort embedding label before the HashPack handshake.
 * Walks the whole ancestorOrigins chain so an opaque data: wrapper cannot hide
 * a real http(s) ancestor behind "unknown app".
 */
export function detectEmbeddingOrigin(win: Window = window): string | null {
  if (!isFramedWindow(win)) return null;
  const chain = ancestorOriginChain(win);
  for (let i = chain.length - 1; i >= 0; i--) {
    const origin = chain[i];
    if (isHttpOrigin(origin)) return origin ?? null;
  }
  const immediate = usableOrigin(chain[0] ?? null);
  if (immediate && immediate !== "about://" && !immediate.startsWith("about:")) return immediate;
  return referrerOrigin(win);
}

export function embeddingOriginLabel(origin: string | null): string {
  if (!origin || origin === "null" || origin === "about://" || origin.startsWith("about:")) {
    return UNKNOWN_APP_LABEL;
  }
  return origin;
}

export function isOpaqueOrigin(origin: string | null | undefined): boolean {
  return !origin || origin === "null" || origin === "about://" || origin.startsWith("about:");
}

/**
 * Label shown on the embed page. A pinned opaque "null" answer must not replace
 * a real outer http(s) ancestor that ancestorOrigins already identified.
 */
export function displayedEmbeddingLabel(
  pinnedOrigin: string | null,
  detectedOrigin: string | null,
): string {
  if (pinnedOrigin && !isOpaqueOrigin(pinnedOrigin)) {
    return embeddingOriginLabel(pinnedOrigin);
  }
  return embeddingOriginLabel(detectedOrigin);
}

export function unidentifiedParent(origin: string | null): boolean {
  return embeddingOriginLabel(origin) === UNKNOWN_APP_LABEL;
}

/**
 * Pairing target after the parent has answered.
 * "*" is required for opaque ("null") and non-http(s) parents because those
 * origins are not valid postMessage targetOrigin values in every engine.
 * Callers must already have checked event.source === window.parent.
 */
export function pairingTargetOrigin(origin: string | null): string | null {
  if (origin === null) return null;
  if (!origin || origin === "null" || !isHttpOrigin(origin)) return "*";
  return origin;
}
