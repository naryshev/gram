import { isFramedWindow } from "./framed-window.js";

export { isFramedWindow };

const IFRAME_OUTBOUND = new Set(["hedera-iframe-query", "hedera-iframe-connect"]);
const IFRAME_INBOUND = "hedera-iframe-response";

let installed = false;

function messageType(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

/**
 * The signed-in Gram app never pairs through the HashPack iframe transport.
 * Pairing lives on the dedicated /embed page. This guard still wraps the
 * wallet library so a framed load cannot broadcast a pairing URI if headers
 * are ever misconfigured and the interstitial is bypassed.
 */
export function installHashPackLibraryGuard(win: Window & typeof globalThis = window): void {
  if (installed || typeof win === "undefined") return;
  installed = true;

  const originalAdd = win.addEventListener.bind(win);
  const originalRemove = win.removeEventListener.bind(win);
  type Listener = EventListenerOrEventListenerObject;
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
      if (messageType(message.data) === IFRAME_INBOUND) return;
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
    if (type && IFRAME_OUTBOUND.has(type)) {
      // The full app never speaks the iframe pairing protocol.
      return;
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
}

/** Skip the library's init-time iframe auto-connect in the signed-in app. */
export function guardConnectorIframeAutoConnect<T extends object>(
  connector: T,
  _win: Window & typeof globalThis = window,
): T {
  const target = connector as T & { checkIframeConnect?: () => Promise<void> };
  if (!target.checkIframeConnect) return connector;
  target.checkIframeConnect = async () => undefined;
  return connector;
}

export function resetHashPackLibraryGuardForTests(): void {
  installed = false;
}

export function iframeParentAnswered(_win: Window = window): boolean {
  return false;
}

export function recordedIframeParentOrigin(): string | null {
  return null;
}

export function waitForIframeParentAnswer(
  _timeoutMs: number,
  _win: Window & typeof globalThis = window,
): Promise<boolean> {
  return Promise.resolve(false);
}
