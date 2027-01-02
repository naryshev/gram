import { isFramedWindow } from "../lib/framed-window.js";
import { pairingTargetOrigin } from "./parent-origin.js";

const IFRAME_QUERY = "hedera-iframe-query";
const IFRAME_CONNECT = "hedera-iframe-connect";
const IFRAME_RESPONSE = "hedera-iframe-response";

type PinnedParent = { origin: string; source: MessageEventSource };

type GramIframeGlobal = typeof globalThis & {
  __gramAllowIframeWallet?: boolean;
  __gramIframeQuerySent?: boolean;
  __gramIframePin?: PinnedParent | null;
  __gramIframeOriginChanged?: boolean;
};

let installed = false;
let consentGranted = false;
let libraryListening = false;
let answerNeedsReplay = false;
let capturedAnswer: { data: unknown; origin: string; source: MessageEventSource } | null = null;
const answerWaiters = new Set<() => void>();
const pinListeners = new Set<(origin: string) => void>();

function gramGlobal(): GramIframeGlobal {
  return globalThis as GramIframeGlobal;
}

function messageType(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

function hasMetadata(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const metadata = (data as { metadata?: unknown }).metadata;
  return Boolean(metadata && typeof metadata === "object");
}

function currentParent(win: Window): Window | null {
  try {
    return win.parent;
  } catch {
    return null;
  }
}

function pinnedParent(): PinnedParent | null {
  return gramGlobal().__gramIframePin ?? null;
}

function originChanged(): boolean {
  return gramGlobal().__gramIframeOriginChanged === true;
}

export function embedConsentGranted(): boolean {
  return consentGranted;
}

export function grantEmbedConsent(): void {
  consentGranted = true;
  // The wallet library posts to window.parent directly. Cross-origin parents
  // cannot be patched, so the library patch reads this flag before querying
  // or sending a pairing URI.
  gramGlobal().__gramAllowIframeWallet = true;
}

export function revokeEmbedConsent(): void {
  consentGranted = false;
  gramGlobal().__gramAllowIframeWallet = false;
}

export function pinnedEmbedParentOrigin(): string | null {
  return pinnedParent()?.origin ?? null;
}

export function embedParentOriginChanged(): boolean {
  return originChanged();
}

export function onEmbedParentPinned(listener: (origin: string) => void): () => void {
  pinListeners.add(listener);
  const current = pinnedEmbedParentOrigin();
  if (current) listener(current);
  return () => pinListeners.delete(listener);
}

export function embedParentAnswered(win: Window = window): boolean {
  const pinned = pinnedParent();
  if (!pinned || originChanged() || !isFramedWindow(win)) return false;
  const parent = currentParent(win);
  return parent !== null && pinned.source === parent;
}

function noteParentAnswer(win: Window, event: MessageEvent): boolean {
  if (messageType(event.data) !== IFRAME_RESPONSE || !hasMetadata(event.data)) return false;
  const parent = currentParent(win);
  if (!parent || event.source !== parent) return false;
  const pinned = pinnedParent();
  if (pinned) {
    if (pinned.source !== event.source || pinned.origin !== event.origin) {
      gramGlobal().__gramIframeOriginChanged = true;
      return false;
    }
    return true;
  }
  gramGlobal().__gramIframePin = { origin: event.origin, source: event.source };
  gramGlobal().__gramIframeOriginChanged = false;
  capturedAnswer = { data: event.data, origin: event.origin, source: event.source };
  answerNeedsReplay = !libraryListening;
  for (const listener of pinListeners) listener(event.origin);
  for (const waiter of answerWaiters) waiter();
  answerWaiters.clear();
  return true;
}

/** Call after the wallet library has registered its iframe response listener. */
export function markEmbedLibraryListening(): void {
  libraryListening = true;
}

/**
 * If the parent answered before the wallet library loaded, deliver that same
 * answer to the library. Does not send another hedera-iframe-query.
 */
export function replayEmbedParentAnswer(win: Window = window): void {
  if (!answerNeedsReplay || !capturedAnswer || !embedParentAnswered(win)) return;
  answerNeedsReplay = false;
  const event = new MessageEvent("message", {
    data: capturedAnswer.data,
    origin: capturedAnswer.origin,
    source: capturedAnswer.source as Window,
  });
  win.dispatchEvent(event);
}

function sendEmbedParentQuery(win: Window): void {
  if (gramGlobal().__gramIframeQuerySent) return;
  const parent = currentParent(win);
  if (!parent || parent === win) return;
  gramGlobal().__gramIframeQuerySent = true;
  try {
    // Discovery carries no pairing URI. "*" is required because the parent
    // origin is unknown until it answers, and HashPack parents may be opaque
    // or a custom scheme such as app://, file://, or capacitor://.
    parent.postMessage({ type: IFRAME_QUERY }, "*");
  } catch {
    gramGlobal().__gramIframeQuerySent = false;
  }
}

export function waitForEmbedParentAnswer(
  timeoutMs: number,
  win: Window & typeof globalThis = window,
): Promise<boolean> {
  if (embedParentAnswered(win)) return Promise.resolve(true);
  if (!consentGranted || !isFramedWindow(win) || originChanged()) return Promise.resolve(false);
  sendEmbedParentQuery(win);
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
 * - A hedera-iframe-response is accepted only from window.parent and only with metadata.
 * - The first valid response pins event.origin and event.source.
 * - Later responses that change origin or source are rejected.
 * - Only one hedera-iframe-query is sent; the wallet library shares that pin.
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
        if (gramGlobal().__gramIframeQuerySent) return;
        gramGlobal().__gramIframeQuerySent = true;
        return post.call(this, message, "*", transfer);
      }
      if (!consentGranted || !embedParentAnswered(win)) return;
      const target = pairingTargetOrigin(pinnedParent()?.origin ?? null);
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
  libraryListening = false;
  answerNeedsReplay = false;
  capturedAnswer = null;
  answerWaiters.clear();
  pinListeners.clear();
  const g = gramGlobal();
  g.__gramAllowIframeWallet = false;
  g.__gramIframeQuerySent = false;
  g.__gramIframePin = null;
  g.__gramIframeOriginChanged = false;
}
