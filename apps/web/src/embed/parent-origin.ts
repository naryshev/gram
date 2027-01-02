import { isFramedWindow } from "../lib/framed-window.js";

export const UNKNOWN_APP_LABEL = "unknown app";

type AncestorLocation = Location & { ancestorOrigins?: DOMStringList };

function usableOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return null;
  return trimmed;
}

/**
 * Best-effort parent label before the HashPack handshake.
 * Opaque and custom-scheme parents cannot be named from ancestorOrigins or
 * referrer, so the consent screen says "unknown app".
 */
export function detectEmbeddingOrigin(win: Window = window): string | null {
  if (!isFramedWindow(win)) return null;
  const ancestors = (win.location as AncestorLocation).ancestorOrigins;
  const fromAncestor = usableOrigin(ancestors && ancestors.length > 0 ? ancestors[0] : null);
  if (fromAncestor) return fromAncestor;
  try {
    if (win.document.referrer) {
      const referrer = new URL(win.document.referrer);
      const origin = usableOrigin(referrer.origin === "null" ? `${referrer.protocol}//${referrer.host}` : referrer.origin);
      if (origin) return origin;
    }
  } catch {
    // Referrer may be missing or unparsable in a framed WebView.
  }
  return null;
}

export function embeddingOriginLabel(origin: string | null): string {
  return origin && origin !== "null" ? origin : UNKNOWN_APP_LABEL;
}

/** http(s) origins can be used as a postMessage targetOrigin. */
export function isHttpOrigin(origin: string | null | undefined): boolean {
  return Boolean(origin && /^https?:\/\/[^/]+$/i.test(origin));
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
