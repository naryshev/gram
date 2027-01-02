import { HASHPACK_FRAME_ORIGINS, isHashPackFrame } from "./hashpack-frame.js";

const ALLOWED_PARENT = HASHPACK_FRAME_ORIGINS[0];
const IFRAME_OUTBOUND = new Set(["hedera-iframe-query", "hedera-iframe-connect"]);
const IFRAME_INBOUND = "hedera-iframe-response";

let installed = false;

function messageType(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

function framedByDisallowedParent(win: Window): boolean {
  try {
    if (win.top === win.self) return false;
  } catch {
    return !isHashPackFrame(win as Window & typeof globalThis);
  }
  return !isHashPackFrame(win as Window & typeof globalThis);
}

/**
 * The Hedera wallet library discovers iframe wallets and can auto-connect during
 * init without checking the parent origin, and it posts iframe messages with '*'.
 * Install this before the library module is evaluated.
 *
 * - Iframe discovery and connect posts are dropped unless the parent is exactly
 *   https://wallet.hashpack.app, and are then sent with that target origin.
 * - The library message listener only sees hedera-iframe-response when
 *   event.origin is that origin and event.source is window.parent.
 * - Automatic iframe connect during init is skipped when the parent is not allowed,
 *   by hiding iframe extensions from the connector until Gram asks explicitly.
 */
export function installHashPackLibraryGuard(win: Window & typeof globalThis = window): void {
  if (installed || typeof win === "undefined") return;
  installed = true;

  const originalAdd = win.addEventListener.bind(win);
  const originalRemove = win.removeEventListener.bind(win);
  type Listener = EventListenerOrEventListenerObject;
  // A listener may be registered separately for capture and bubble phases.
  const messageListeners = new Map<Listener, Map<boolean, EventListener>>();
  const isCapture = (options?: boolean | EventListenerOptions) =>
    typeof options === "boolean" ? options : Boolean(options?.capture);
  const abortCleanups = new Map<EventListener, () => void>();
  const forget = (listener: Listener, capture: boolean, wrapped: EventListener) => {
    const phases = messageListeners.get(listener);
    if (phases?.get(capture) !== wrapped) return;
    abortCleanups.get(wrapped)?.();
    abortCleanups.delete(wrapped);
    phases.delete(capture);
    if (phases.size === 0) messageListeners.delete(listener);
  };

  win.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type !== "message" || !listener) {
      return originalAdd(type, listener, options);
    }
    const capture = isCapture(options);
    const detail = typeof options === "object" ? options : undefined;
    if (detail?.signal?.aborted) return;
    let phases = messageListeners.get(listener);
    if (phases?.has(capture)) return originalAdd(type, phases.get(capture)!, options);

    const wrapped: EventListener = (event) => {
      if (detail?.once) forget(listener, capture, wrapped);
      const message = event as MessageEvent;
      if (messageType(message.data) === IFRAME_INBOUND) {
        if (message.origin !== ALLOWED_PARENT || message.source !== win.parent) return;
      }
      if (typeof listener === "function") listener.call(win, message);
      else listener.handleEvent(message);
    };
    originalAdd(type, wrapped, options);
    if (!phases) {
      phases = new Map();
      messageListeners.set(listener, phases);
    }
    phases.set(capture, wrapped);
    const signal = detail?.signal;
    if (signal) {
      const onAbort = () => forget(listener, capture, wrapped);
      signal.addEventListener("abort", onAbort, { once: true });
      abortCleanups.set(wrapped, () => signal.removeEventListener("abort", onAbort));
    }
  }) as typeof win.addEventListener;

  win.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    const capture = isCapture(options);
    const wrapped = type === "message" && listener ? messageListeners.get(listener)?.get(capture) : undefined;
    if (!wrapped) return originalRemove(type, listener, options);
    originalRemove(type, wrapped, options);
    forget(listener, capture, wrapped);
  }) as typeof win.removeEventListener;

  const originalPost = win.postMessage.bind(win);
  const guardedPost = function (
    this: Window,
    message: unknown,
    targetOriginOrOptions?: string | WindowPostMessageOptions,
    transfer?: Transferable[],
  ) {
    const type = messageType(message);
    if (type && IFRAME_OUTBOUND.has(type)) {
      if (!isHashPackFrame(win)) return;
      return (originalPost as (message: unknown, targetOrigin: string, transfer?: Transferable[]) => void)(message, ALLOWED_PARENT, transfer);
    }
    if (typeof targetOriginOrOptions === "object") {
      return originalPost(message, targetOriginOrOptions);
    }
    return (originalPost as (message: unknown, targetOrigin: string, transfer?: Transferable[]) => void)(message, targetOriginOrOptions ?? "*", transfer);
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

/**
 * Prevent the library's init-time checkIframeConnect from pairing when the
 * parent is not the allowed HashPack origin. The method is private in the
 * typings but present on the instance at runtime.
 */
export function guardConnectorIframeAutoConnect<T extends object>(
  connector: T,
  win: Window & typeof globalThis = window,
): T {
  if (!framedByDisallowedParent(win)) return connector;
  const target = connector as T & { checkIframeConnect?: () => Promise<void> };
  target.checkIframeConnect = async () => undefined;
  return connector;
}

export function resetHashPackLibraryGuardForTests(): void {
  installed = false;
}
