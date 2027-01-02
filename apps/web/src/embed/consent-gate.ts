export const CONSENT_DWELL_MS = 600;
/** Banner can be slightly clipped by a parent margin and still count as visible. */
export const CONSENT_VISIBILITY_THRESHOLD = 0.9;

export type ConsentGateState = {
  ready: boolean;
  reason: string;
};

type VisibilityEntry = IntersectionObserverEntry & { isVisible?: boolean };

export function supportsTrackVisibility(): boolean {
  return (
    typeof IntersectionObserver !== "undefined" &&
    "IntersectionObserverEntry" in globalThis &&
    "isVisible" in IntersectionObserverEntry.prototype
  );
}

type ConsentTestGlobal = typeof globalThis & { __gramTestTrustedClick?: boolean };

function clickIsTrusted(event: { isTrusted: boolean }): boolean {
  if (event.isTrusted) return true;
  // jsdom cannot mark script clicks trusted. The override is ignored outside tests.
  return (
    import.meta.env.MODE === "test" &&
    (globalThis as ConsentTestGlobal).__gramTestTrustedClick === true
  );
}

export function clickLooksHuman(event: { isTrusted: boolean }, doc: Document = document): boolean {
  if (!clickIsTrusted(event)) return false;
  if (doc.visibilityState !== "visible") return false;
  if (typeof doc.hasFocus === "function" && !doc.hasFocus()) return false;
  return true;
}

/**
 * Tracks whether the consent controls have stayed visible and focused long enough
 * for a real tap. Timers reset when the page hides or loses focus.
 */
export function createConsentDwell(options: {
  dwellMs?: number;
  now?: () => number;
  onChange: (state: ConsentGateState) => void;
}): {
  start: (targets: Element[]) => void;
  noteActivity: () => void;
  stop: () => void;
  isReady: () => boolean;
} {
  const dwellMs = options.dwellMs ?? CONSENT_DWELL_MS;
  const now = options.now ?? (() => Date.now());
  let visibleSince: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let observer: IntersectionObserver | null = null;
  let ready = false;
  const track = supportsTrackVisibility();
  const visibleTargets = new Set<Element>();
  let watched: Element[] = [];

  const publish = (reason: string) => {
    options.onChange({ ready, reason });
  };

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const reset = (reason: string) => {
    ready = false;
    visibleSince = null;
    clearTimer();
    publish(reason);
  };

  const schedule = () => {
    // A cross-origin iframe often reports hasFocus() === false until the user
    // clicks it. Dwell only requires the page to be visible; the click itself
    // still has to be trusted and focused.
    if (document.visibilityState !== "visible") {
      reset("hidden");
      return;
    }
    if (track && watched.some((target) => !visibleTargets.has(target))) {
      reset("obscured");
      return;
    }
    if (visibleSince === null) visibleSince = now();
    const elapsed = now() - visibleSince;
    if (elapsed >= dwellMs) {
      ready = true;
      clearTimer();
      publish("ready");
      return;
    }
    ready = false;
    publish("dwell");
    clearTimer();
    timer = setTimeout(() => schedule(), dwellMs - elapsed);
  };

  const frameInteractable = () =>
    document.visibilityState === "visible" &&
    (!track || watched.every((target) => visibleTargets.has(target)));

  const restartIfInteractable = () => {
    if (document.visibilityState !== "visible") {
      reset("hidden");
      return;
    }
    // Returning to the tab does not always focus the frame. Restart the dwell
    // when the frame is focused or still interactable. Clicks still require
    // isTrusted, visibility, and focus.
    if ((document.hasFocus && document.hasFocus()) || frameInteractable()) schedule();
  };

  const onVis = () => {
    if (document.visibilityState !== "visible") reset("hidden");
    else restartIfInteractable();
  };
  const onBlur = () => {
    reset("blur");
    // Tab hide/show can blur the frame and never fire focus again.
    if (document.visibilityState === "visible") restartIfInteractable();
  };
  const onFocus = () => schedule();
  const onPointerEnter = () => restartIfInteractable();

  return {
    start(targets) {
      watched = targets;
      document.addEventListener("visibilitychange", onVis);
      document.addEventListener("pointerenter", onPointerEnter);
      window.addEventListener("blur", onBlur);
      window.addEventListener("focus", onFocus);
      if (track && typeof IntersectionObserver !== "undefined") {
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries as VisibilityEntry[]) {
              if (entry.isIntersecting && entry.isVisible) visibleTargets.add(entry.target);
              else visibleTargets.delete(entry.target);
            }
            schedule();
          },
          {
            threshold: CONSENT_VISIBILITY_THRESHOLD,
            trackVisibility: true,
            delay: 100,
          } as IntersectionObserverInit,
        );
        for (const target of targets) observer.observe(target);
      }
      schedule();
    },
    noteActivity() {
      schedule();
    },
    stop() {
      clearTimer();
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
      document.removeEventListener("pointerenter", onPointerEnter);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    },
    isReady() {
      return ready;
    },
  };
}
