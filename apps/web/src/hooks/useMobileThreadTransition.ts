import type { MouseEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export type MobileThreadPhase = "idle" | "entering" | "open" | "dragging" | "exiting";

const THREAD_FALLBACK_MS = 320;
const DRAG_INTENT_MIN_PX = 10;
const DRAG_INTENT_RATIO = 1.25;
const SWIPE_COMMIT_RATIO = 0.32;
const SWIPE_COMMIT_VELOCITY = 0.45; // px/ms
const SWIPE_FLICK_MIN_PX = 24;
const UNDERLAY_PARALLAX_PCT = 30;

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastTime: number;
  offsetX: number;
  velocityX: number;
  intent: "pending" | "horizontal" | "vertical";
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function shouldIgnoreSwipeStart(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest("input, textarea, select, [contenteditable='true'], [data-no-swipe-back]")) {
    return true;
  }
  let node: Element | null = target;
  while (node && node !== root) {
    if (node instanceof HTMLElement) {
      const style = window.getComputedStyle(node);
      if (
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        node.scrollWidth > node.clientWidth + 1 &&
        node.scrollLeft > 0
      ) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

export interface MobileThreadTransitionResult {
  active: boolean;
  phase: MobileThreadPhase;
  overlayRef: RefObject<HTMLElement | null>;
  underlayRef: RefObject<HTMLElement | null>;
  scrimRef: RefObject<HTMLDivElement | null>;
  triggerBack: (event?: MouseEvent<HTMLElement>) => boolean;
  overlayHandlers: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  };
}

export function useMobileThreadTransition({
  mobile,
  threadOpen,
  pathname,
  onNavigateBack,
}: {
  mobile: boolean;
  threadOpen: boolean;
  pathname: string;
  onNavigateBack: () => void;
}): MobileThreadTransitionResult {
  const active = mobile && threadOpen;
  const [phase, setPhase] = useState<MobileThreadPhase>("idle");

  const overlayRef = useRef<HTMLElement | null>(null);
  const underlayRef = useRef<HTMLElement | null>(null);
  const scrimRef = useRef<HTMLDivElement | null>(null);

  const wasNonThreadMobileRef = useRef(false);
  const exitingRef = useRef(false);
  const dragRef = useRef<DragState | null>(null);
  const enterRaf1Ref = useRef<number | null>(null);
  const enterRaf2Ref = useRef<number | null>(null);
  const exitCleanupRef = useRef<(() => void) | null>(null);
  const motionPendingRef = useRef(false);
  const onNavigateBackRef = useRef(onNavigateBack);
  onNavigateBackRef.current = onNavigateBack;

  const clearInlineStyles = useCallback(() => {
    if (overlayRef.current) overlayRef.current.style.transform = "";
    if (underlayRef.current) underlayRef.current.style.transform = "";
    if (scrimRef.current) scrimRef.current.style.opacity = "";
  }, []);

  const cancelEnterFrames = useCallback(() => {
    if (enterRaf1Ref.current !== null) {
      window.cancelAnimationFrame(enterRaf1Ref.current);
      enterRaf1Ref.current = null;
    }
    if (enterRaf2Ref.current !== null) {
      window.cancelAnimationFrame(enterRaf2Ref.current);
      enterRaf2Ref.current = null;
    }
  }, []);

  const cancelExit = useCallback(() => {
    if (exitCleanupRef.current) {
      exitCleanupRef.current();
      exitCleanupRef.current = null;
    }
    exitingRef.current = false;
  }, []);

  useLayoutEffect(() => {
    cancelEnterFrames();
    cancelExit();
    dragRef.current = null;
    clearInlineStyles();

    if (!active) {
      setPhase("idle");
      wasNonThreadMobileRef.current = mobile && !threadOpen;
      return;
    }

    const shouldAnimatePush = wasNonThreadMobileRef.current && !prefersReducedMotion();
    wasNonThreadMobileRef.current = false;

    if (!shouldAnimatePush) {
      setPhase("open");
      return;
    }

    setPhase("entering");
    enterRaf1Ref.current = window.requestAnimationFrame(() => {
      enterRaf1Ref.current = null;
      enterRaf2Ref.current = window.requestAnimationFrame(() => {
        enterRaf2Ref.current = null;
        setPhase("open");
      });
    });

    return () => {
      cancelEnterFrames();
    };
  }, [active, mobile, threadOpen, pathname, cancelEnterFrames, cancelExit, clearInlineStyles]);

  useEffect(() => {
    return () => {
      cancelEnterFrames();
      cancelExit();
    };
  }, [cancelEnterFrames, cancelExit]);

  // Promote layers only during motion and release them after the thread settles.
  useLayoutEffect(() => {
    if (!active) {
      motionPendingRef.current = false;
      return;
    }
    const overlay = overlayRef.current;
    const underlay = underlayRef.current;
    const scrim = scrimRef.current;
    const setPromoted = (promoted: boolean) => {
      if (overlay) overlay.style.willChange = promoted ? "transform" : "auto";
      if (underlay) underlay.style.willChange = promoted ? "transform" : "auto";
      if (scrim) scrim.style.willChange = promoted ? "opacity" : "auto";
    };

    if (prefersReducedMotion() || phase === "idle") {
      motionPendingRef.current = false;
      setPromoted(false);
      return;
    }
    if (phase === "entering" || phase === "dragging" || phase === "exiting") {
      motionPendingRef.current = true;
      setPromoted(true);
      return;
    }
    if (!motionPendingRef.current) {
      setPromoted(false);
      return;
    }

    setPromoted(true);
    const settle = () => {
      motionPendingRef.current = false;
      setPromoted(false);
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === overlay && event.propertyName === "transform") settle();
    };
    overlay?.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(settle, THREAD_FALLBACK_MS);
    return () => {
      overlay?.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [active, phase, pathname]);

  const triggerBack = useCallback(
    (event?: MouseEvent<HTMLElement>): boolean => {
      if (!active) return false;
      if (prefersReducedMotion()) {
        clearInlineStyles();
        if (event) {
          // Let <Link to="/chats"> perform immediate navigation with zero delay.
          return false;
        }
        onNavigateBackRef.current();
        return true;
      }

      event?.preventDefault();
      if (exitingRef.current) return true;

      cancelEnterFrames();
      dragRef.current = null;
      exitingRef.current = true;
      clearInlineStyles();
      setPhase("exiting");

      let completed = false;
      const overlay = overlayRef.current;

      const finish = () => {
        if (completed) return;
        completed = true;
        cleanup();
        exitingRef.current = false;
        onNavigateBackRef.current();
      };

      const onTransitionEnd = (transitionEvent: TransitionEvent) => {
        if (
          transitionEvent.target === overlay &&
          transitionEvent.propertyName === "transform"
        ) {
          finish();
        }
      };

      overlay?.addEventListener("transitionend", onTransitionEnd);
      const timer = window.setTimeout(finish, THREAD_FALLBACK_MS);

      const cleanup = () => {
        overlay?.removeEventListener("transitionend", onTransitionEnd);
        window.clearTimeout(timer);
        if (exitCleanupRef.current === cleanup) {
          exitCleanupRef.current = null;
        }
      };

      exitCleanupRef.current = cleanup;
      return true;
    },
    [active, cancelEnterFrames, clearInlineStyles],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!active || exitingRef.current) return;
      if (event.pointerType === "mouse") return;
      if (event.isPrimary === false) return;
      if (shouldIgnoreSwipeStart(event.target, overlayRef.current)) return;

      const now = performance.now();
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastTime: now,
        offsetX: 0,
        velocityX: 0,
        intent: "pending",
      };
    },
    [active],
  );

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || drag.intent === "vertical") return;

    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;

    if (drag.intent === "pending") {
      if (Math.abs(dy) > DRAG_INTENT_MIN_PX && Math.abs(dy) >= Math.abs(dx)) {
        drag.intent = "vertical";
        return;
      }
      if (dx < -DRAG_INTENT_MIN_PX) {
        drag.intent = "vertical";
        return;
      }
      if (dx > DRAG_INTENT_MIN_PX && dx > Math.abs(dy) * DRAG_INTENT_RATIO) {
        drag.intent = "horizontal";
        try {
          overlayRef.current?.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic events in tests may not have an active OS pointer.
        }
        setPhase("dragging");
      } else {
        return;
      }
    }

    const offsetX = Math.max(0, dx);
    const now = performance.now();
    const dt = now - drag.lastTime;
    if (dt > 0) {
      const instantVelocity = (event.clientX - drag.lastX) / dt;
      drag.velocityX = drag.velocityX * 0.35 + instantVelocity * 0.65;
    }
    drag.lastX = event.clientX;
    drag.lastTime = now;
    drag.offsetX = offsetX;

    const width = overlayRef.current?.clientWidth || window.innerWidth || 390;
    const progress = Math.min(1, Math.max(0, offsetX / width));

    if (overlayRef.current) {
      overlayRef.current.style.transform = `translate3d(${offsetX}px, 0, 0)`;
    }
    if (underlayRef.current) {
      const underlayPct = -UNDERLAY_PARALLAX_PCT * (1 - progress);
      underlayRef.current.style.transform = `translate3d(${underlayPct.toFixed(3)}%, 0, 0)`;
    }
    if (scrimRef.current) {
      scrimRef.current.style.opacity = String(Math.max(0, 1 - progress));
    }
  }, []);

  const finishPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      dragRef.current = null;

      try {
        if (overlayRef.current?.hasPointerCapture?.(event.pointerId)) {
          overlayRef.current.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore capture release errors on synthetic events.
      }

      if (drag.intent !== "horizontal") return;

      const width = overlayRef.current?.clientWidth || window.innerWidth || 390;
      const shouldCommit =
        !cancelled &&
        (drag.offsetX >= width * SWIPE_COMMIT_RATIO ||
          (drag.offsetX >= SWIPE_FLICK_MIN_PX && drag.velocityX >= SWIPE_COMMIT_VELOCITY));

      if (shouldCommit) {
        triggerBack();
      } else {
        clearInlineStyles();
        setPhase("open");
      }
    },
    [clearInlineStyles, triggerBack],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      finishPointerDrag(event, false);
    },
    [finishPointerDrag],
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      finishPointerDrag(event, true);
    },
    [finishPointerDrag],
  );

  return {
    active,
    phase,
    overlayRef,
    underlayRef,
    scrimRef,
    triggerBack,
    overlayHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
    },
  };
}
