import { isFramedWindow } from "../lib/framed-window.js";
import { pairingTargetOrigin } from "./parent-origin.js";

const IFRAME_QUERY = "hedera-iframe-query";
const IFRAME_CONNECT = "hedera-iframe-connect";
const IFRAME_RESPONSE = "hedera-iframe-response";

type PinnedParent = { origin: string; source: MessageEventSource };

let installed = false;
let consentGranted = false;
let pinnedParent: PinnedParent | null = null;
let originChanged = false;
const answerWaiters = new Set<() => void>();

function messageType(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

function currentParent(win: Window): Window | null {
  try {
    return win.parent;
  } catch {
    return null;
  }
}

export function embedConsentGranted(): boolean {
  return consentGranted;
}

export function grantEmbedConsent(): void {
  consentGranted = true;
  // The wallet library posts to window.parent directly. Cross-origin parents
  // cannot be patched, so the library patch reads this flag before querying
  // or sending a pairing URI.
  (globalThis as typeof globalThis & { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet = true;
}

export function pinnedEmbedParentOrigin(): string | null {
  return pinnedParent?.origin ?? null;
}

export function embedParentOriginChanged(): boolean {
  return originChanged;
}

export function embedParentAnswered(win: Window = window): boolean {
  if (!pinnedParent || originChanged || !isFramedWindow(win)) return false;
  const parent = currentParent(win);
  return parent !== null && pinnedParent.source === parent;
}

function noteParentAnswer(win: Window, event: MessageEvent): boolean {
  if (messageType(event.data) !== IFRAME_RESPONSE) return false;
  const parent = currentParent(win);
  if (!parent || event.source !== parent) return false;
  if (pinnedParent) {
    if (pinnedParent.source !== event.source || pinnedParent.origin !== event.origin) {
      originChanged = true;
      return false;
    }
    return true;
  }
  pinnedParent = { origin: event.origin, source: event.source };
  originChanged = false;
  for (const waiter of answerWaiters) waiter();
  answerWaiters.clear();
  return true;
}

/** Re-send discovery. Safe after the parent has already answered. */
export function requestEmbedParentQuery(win: Window & typeof globalThis = window): void {
  if (!consentGranted || !isFramedWindow(win) || originChanged) return;
  const parent = currentParent(win);
  if (!parent || parent === win) return;
  try {
    parent.postMessage({ type: IFRAME_QUERY }, "*");
  } catch {
    // The waiter still times out if the parent never answers.
  }
}

export function waitForEmbedParentAnswer(
  timeoutMs: number,
  win: Window & typeof globalThis = window,
): Promise<boolean> {
  if (embedParentAnswered(win)) return Promise.resolve(true);
  if (!consentGranted || !isFramedWindow(win) || originChanged) return Promise.resolve(false);
  const parent = currentParent(win);
  if (parent && parent !== win) {
    try {
      // Discovery carries no pairing URI. "*" is required because the parent
      // origin is unknown until it answers, and HashPack parents may be opaque
      // or a custom scheme such as app://, file://, or capacitor://.
      parent.postMessage({ type: IFRAME_QUERY }, "*");
    } catch {
      // The timeout still resolves the wait.
    }
  }
  return new Promise((resolve) => {
    const timer = win.setTimeout(() => {
      answerWaiters.delete(done);
      resolve(embedParentAnswered(win));
    }, timeoutMs);
    const done = () => {
      win.clearTimeout(timer);
      resolve(embedParentAnswered(win));
    };
    answerWaiters.add(done);
  });
}

/**
 * Guard iframe pairing for the dedicated embed page.
 *
 * - Pairing starts only after grantEmbedConsent().
 * - A hedera-iframe-response is accepted only from window.parent.
 * - The first valid response pins event.origin and event.source.
 * - Later responses that change origin or source are rejected.
 * - The pairing URI is posted to the pinned http(s) origin. "*" is used only
 *   after consent, and only when the pinned origin is opaque or not http(s),
 *   because those values are not valid postMessage targetOrigin values.
 */
export function installEmbedIframeGuard(win: Window & typeof globalThis = window): void {
  if (installed || typeof win === "undefined") return;
  installed = true;

  const originalAdd = win.addEventListener.bind(win);
  originalAdd("message", (event) => {
    noteParentAnswer(win, event as MessageEvent);
  });

  const originalPost = win.postMessage.bind(win);
  const post = originalPost as (
    message: unknown,
    targetOrigin: string,
    transfer?: Transferable[],
  ) => void;

  const guardedPost = function (
    this: Window,
    message: unknown,
    targetOriginOrOptions?: string | WindowPostMessageOptions,
    transfer?: Transferable[],
  ) {
    const type = messageType(message);
    if (type === IFRAME_QUERY || type === IFRAME_CONNECT) {
      if (!isFramedWindow(win)) return;
      const parent = currentParent(win);
      if (!parent || this !== parent) return;
      if (type === IFRAME_QUERY) {
        if (!consentGranted) return;
        return post.call(this, message, "*", transfer);
      }
      if (!consentGranted || !embedParentAnswered(win)) return;
      const target = pairingTargetOrigin(pinnedParent?.origin ?? null);
      if (!target) return;
      return post.call(this, message, target, transfer);
    }
    if (typeof targetOriginOrOptions === "object") {
      return originalPost(message, targetOriginOrOptions);
    }
    return post(message, targetOriginOrOptions ?? "*", transfer);
  } as typeof win.postMessage;

  win.postMessage = guardedPost;
  try {
    win.Window.prototype.postMessage = guardedPost as typeof win.Window.prototype.postMessage;
  } catch {
    // Some environments keep postMessage on the window instance only.
  }
  try {
    if (win.parent && win.parent !== win) win.parent.postMessage = guardedPost;
  } catch {
    // Cross-origin parents still use the prototype/window patch on this window.
  }
}

export function resetEmbedIframeGuardForTests(): void {
  installed = false;
  consentGranted = false;
  pinnedParent = null;
  originChanged = false;
  answerWaiters.clear();
  (globalThis as typeof globalThis & { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet = false;
}
