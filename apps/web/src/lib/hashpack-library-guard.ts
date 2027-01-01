type ParentAnswer = { origin: string; source: MessageEventSource };

let installed = false;
let answeredParent: ParentAnswer | null = null;
const answerWaiters = new Set<() => void>();

const IFRAME_OUTBOUND = new Set(["hedera-iframe-query", "hedera-iframe-connect"]);
const IFRAME_INBOUND = "hedera-iframe-response";

function messageType(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const type = (data as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

export function isFramedWindow(win: Window = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

function currentParent(win: Window): Window | null {
  try {
    return win.parent;
  } catch {
    return null;
  }
}

/** True when the parent that answered is still this window's parent. */
export function iframeParentAnswered(win: Window = window): boolean {
  if (!answeredParent || !isFramedWindow(win)) return false;
  const parent = currentParent(win);
  return parent !== null && answeredParent.source === parent;
}

export function recordedIframeParentOrigin(): string | null {
  return answeredParent?.origin ?? null;
}

function noteParentAnswer(win: Window, event: MessageEvent): void {
  if (messageType(event.data) !== IFRAME_INBOUND) return;
  const parent = currentParent(win);
  if (!parent || event.source !== parent) return;
  answeredParent = { origin: event.origin, source: event.source };
  for (const waiter of answerWaiters) waiter();
  answerWaiters.clear();
}

/**
 * Wait until window.parent answers hedera-iframe-query, or until timeoutMs.
 * Used so a framed connect can choose the in-frame path only after an answer.
 */
export function waitForIframeParentAnswer(
  timeoutMs: number,
  win: Window & typeof globalThis = window,
): Promise<boolean> {
  if (iframeParentAnswered(win)) return Promise.resolve(true);
  if (!isFramedWindow(win)) return Promise.resolve(false);
  const parent = currentParent(win);
  if (parent && parent !== win) {
    try {
      // Discovery carries no pairing string. "*" is required because the parent
      // origin is unknown until it answers, and may be opaque or a custom scheme.
      parent.postMessage({ type: "hedera-iframe-query" }, "*");
    } catch {
      // The timeout still resolves the wait.
    }
  }
  return new Promise((resolve) => {
    const timer = win.setTimeout(() => {
      answerWaiters.delete(done);
      resolve(iframeParentAnswered(win));
    }, timeoutMs);
    const done = () => {
      win.clearTimeout(timer);
      resolve(iframeParentAnswered(win));
    };
    answerWaiters.add(done);
  });
}

function pairingTargetOrigin(): string | null {
  if (!answeredParent) return null;
  const origin = answeredParent.origin;
  // An opaque parent reports origin "null", and custom schemes such as
  // capacitor:// or app:// are not valid postMessage target origins in every
  // engine. "*" is allowed only for that recorded parent, and only because the
  // caller already checked event.source === window.parent for the same parent.
  if (!origin || origin === "null" || !/^https?:\/\//i.test(origin)) return "*";
  return origin;
}

/**
 * The Hedera wallet library discovers iframe wallets and can auto-connect during
 * init. Install this before the library module is evaluated.
 *
 * - Iframe discovery queries are sent to window.parent when framed.
 * - A hedera-iframe-response is accepted only when event.source is window.parent.
 *   The responding parent's event.origin is recorded.
 * - The pairing message is posted only to that recorded origin. If the origin is
 *   opaque ("null") or not http(s), the target is "*" only when the recorded
 *   source is still window.parent.
 * - Library init auto-connect runs only after that parent has answered.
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

  // Record the parent answer even if no library listener is attached yet.
  originalAdd("message", (event) => {
    noteParentAnswer(win, event as MessageEvent);
  });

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
        noteParentAnswer(win, message);
        if (message.source !== currentParent(win)) return;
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
      if (!isFramedWindow(win)) return;
      const parent = currentParent(win);
      if (!parent || parent !== this) {
        // Only messages aimed at the parent are iframe transport messages.
        // window.postMessage from the page itself targets this window.
        if (this !== parent) return;
      }
      if (type === "hedera-iframe-query") {
        return post.call(this, message, "*", transfer);
      }
      if (!iframeParentAnswered(win)) return;
      const target = pairingTargetOrigin();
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

/**
 * Skip the library's init-time iframe auto-connect unless the parent has already
 * answered hedera-iframe-query. Explicit connect waits for that answer separately.
 */
export function guardConnectorIframeAutoConnect<T extends object>(
  connector: T,
  win: Window & typeof globalThis = window,
): T {
  const target = connector as T & { checkIframeConnect?: () => Promise<void> };
  const original = target.checkIframeConnect?.bind(connector);
  if (!original) return connector;
  target.checkIframeConnect = async () => {
    if (isFramedWindow(win) && !iframeParentAnswered(win)) return;
    if (!isFramedWindow(win)) return original();
    return original();
  };
  return connector;
}

export function resetHashPackLibraryGuardForTests(): void {
  installed = false;
  answeredParent = null;
  answerWaiters.clear();
}
