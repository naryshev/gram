import { hasExactKeys, isRecord } from "./json-object.js";

export const EMBED_NS = "embed";
export const EMBED_VERSION = 1;
export const EMBED_MAX_BYTES = 2048;
export const EMBED_APP_ORIGIN = "https://app.usegram.app";

export const EMBED_DAPP_ID = /^dapp_[0-9a-f]{32}$/;
export const EMBED_PEER = /^0\.0\.[1-9][0-9]{0,15}$/;
export const EMBED_CONTEXT_KIND = /^[a-z][a-z0-9_-]{0,31}$/;

export const EMBED_THEMES = ["light", "dark", "auto"] as const;
export type EmbedTheme = (typeof EMBED_THEMES)[number];

export const EMBED_ERROR_CODES = [
  "BAD_MESSAGE",
  "APP_NOT_APPROVED",
  "ORIGIN_NOT_ALLOWED",
  "CONSENT_REVOKED",
  "PEER_INVALID",
  "WALLET_UNAVAILABLE",
  "SESSION_EXPIRED",
  "RATE_LIMITED",
  "INTERNAL",
] as const;
export type EmbedErrorCode = (typeof EMBED_ERROR_CODES)[number];

/** Never posted to the host. The widget is inert; these exist for the local console and tests. */
export const EMBED_HOST_HIDDEN_ERRORS: ReadonlySet<EmbedErrorCode> = new Set([
  "APP_NOT_APPROVED",
  "ORIGIN_NOT_ALLOWED",
]);

export const EMBED_PRE_CONSENT_EVENTS: ReadonlySet<WidgetEvent["type"]> = new Set([
  "ready",
  "consentRequired",
  "resize",
  "error",
]);

export type EmbedContext = {
  kind: string;
  id: string;
  title: string;
};

export type HostMessage =
  | { gram: "embed"; v: 1; type: "open"; peer: string; context?: EmbedContext }
  | { gram: "embed"; v: 1; type: "setTheme"; theme: EmbedTheme }
  | { gram: "embed"; v: 1; type: "close" };

export type WidgetEvent =
  | { gram: "embed"; v: 1; type: "ready" }
  | { gram: "embed"; v: 1; type: "consentRequired" }
  | { gram: "embed"; v: 1; type: "state"; signedIn: boolean; unread: number }
  | { gram: "embed"; v: 1; type: "threadOpened"; peer: string }
  | { gram: "embed"; v: 1; type: "resize"; h: number }
  | { gram: "embed"; v: 1; type: "error"; code: EmbedErrorCode };

const encoder = new TextEncoder();

export function isEmbedDappId(value: string): boolean {
  return EMBED_DAPP_ID.test(value);
}

export function isEmbedPeer(value: string): boolean {
  return EMBED_PEER.test(value);
}

function isStrippedCode(code: number): boolean {
  if (code < 0x20 || code === 0x7f) return true;
  if (code >= 0x80 && code <= 0x9f) return true;
  if (code === 0x061c || code === 0x200e || code === 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return false;
}

export function stripControlChars(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!isStrippedCode(code)) out += text[i];
  }
  return out;
}

export function unverifiedContextLabel(appName: string, title: string): string {
  const name = stripControlChars(appName).slice(0, 80) || "app";
  return `From ${name}, unverified: ${stripControlChars(title)}`;
}

export function isPrintableAscii(text: string, min: number, max: number): boolean {
  if (text.length < min || text.length > max) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isEmbedEnvelope(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.gram === EMBED_NS && value.v === EMBED_VERSION;
}

export function embedMessageBytes(value: unknown): number | null {
  if (!isEmbedEnvelope(value)) return null;
  try {
    return encoder.encode(JSON.stringify(value)).length;
  } catch {
    return null;
  }
}

function oversize(value: unknown): boolean {
  const bytes = embedMessageBytes(value);
  return bytes === null || bytes > EMBED_MAX_BYTES;
}

function envelopeBase(value: unknown): Record<string, unknown> | null {
  if (!isEmbedEnvelope(value)) return null;
  if (typeof value.type !== "string") return null;
  if (oversize(value)) return null;
  return value;
}

function parseContext(value: unknown): EmbedContext | null {
  if (!isRecord(value) || !hasExactKeys(value, ["kind", "id", "title"])) return null;
  if (typeof value.kind !== "string" || !EMBED_CONTEXT_KIND.test(value.kind)) return null;
  if (typeof value.id !== "string" || !isPrintableAscii(value.id, 1, 64)) return null;
  if (typeof value.title !== "string" || !isPrintableAscii(value.title, 1, 80)) return null;
  return { kind: value.kind, id: value.id, title: value.title };
}

function isTheme(value: unknown): value is EmbedTheme {
  return value === "light" || value === "dark" || value === "auto";
}

function isErrorCode(value: unknown): value is EmbedErrorCode {
  return typeof value === "string" && (EMBED_ERROR_CODES as readonly string[]).includes(value);
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function parseHostMessage(value: unknown): HostMessage | null {
  const msg = envelopeBase(value);
  if (!msg) return null;
  if (msg.type === "open") {
    if (msg.context === undefined) {
      if (!hasExactKeys(msg, ["gram", "v", "type", "peer"])) return null;
    } else if (!hasExactKeys(msg, ["gram", "v", "type", "peer", "context"])) {
      return null;
    }
    if (typeof msg.peer !== "string" || !isEmbedPeer(msg.peer)) return null;
    if (msg.context === undefined) {
      return { gram: "embed", v: 1, type: "open", peer: msg.peer };
    }
    const context = parseContext(msg.context);
    if (!context) return null;
    return { gram: "embed", v: 1, type: "open", peer: msg.peer, context };
  }
  if (msg.type === "setTheme") {
    if (!hasExactKeys(msg, ["gram", "v", "type", "theme"]) || !isTheme(msg.theme)) return null;
    return { gram: "embed", v: 1, type: "setTheme", theme: msg.theme };
  }
  if (msg.type === "close") {
    if (!hasExactKeys(msg, ["gram", "v", "type"])) return null;
    return { gram: "embed", v: 1, type: "close" };
  }
  return null;
}

export function parseWidgetEvent(value: unknown): WidgetEvent | null {
  const msg = envelopeBase(value);
  if (!msg) return null;
  if (msg.type === "ready") {
    if (!hasExactKeys(msg, ["gram", "v", "type"])) return null;
    return { gram: "embed", v: 1, type: "ready" };
  }
  if (msg.type === "consentRequired") {
    if (!hasExactKeys(msg, ["gram", "v", "type"])) return null;
    return { gram: "embed", v: 1, type: "consentRequired" };
  }
  if (msg.type === "state") {
    if (!hasExactKeys(msg, ["gram", "v", "type", "signedIn", "unread"])) return null;
    if (typeof msg.signedIn !== "boolean" || !isIntInRange(msg.unread, 0, 999)) return null;
    return { gram: "embed", v: 1, type: "state", signedIn: msg.signedIn, unread: msg.unread };
  }
  if (msg.type === "threadOpened") {
    if (!hasExactKeys(msg, ["gram", "v", "type", "peer"])) return null;
    if (typeof msg.peer !== "string" || !isEmbedPeer(msg.peer)) return null;
    return { gram: "embed", v: 1, type: "threadOpened", peer: msg.peer };
  }
  if (msg.type === "resize") {
    if (!hasExactKeys(msg, ["gram", "v", "type", "h"]) || !isIntInRange(msg.h, 120, 2000)) return null;
    return { gram: "embed", v: 1, type: "resize", h: msg.h };
  }
  if (msg.type === "error") {
    if (!hasExactKeys(msg, ["gram", "v", "type", "code"]) || !isErrorCode(msg.code)) return null;
    return { gram: "embed", v: 1, type: "error", code: msg.code };
  }
  return null;
}

export function hostMayReceive(event: WidgetEvent, consented: boolean): boolean {
  if (event.type === "error" && EMBED_HOST_HIDDEN_ERRORS.has(event.code)) return false;
  if (!consented && !EMBED_PRE_CONSENT_EVENTS.has(event.type)) return false;
  return true;
}

export function encodeHostMessage(message: HostMessage): HostMessage {
  return message;
}

export function encodeWidgetEvent(event: WidgetEvent): WidgetEvent {
  return event;
}
