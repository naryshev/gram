import { useEffect, useRef, useState, type RefObject } from "react";
import {
  PULL_HOLD_PX,
  classifyPullIntent,
  dampPull,
  pullPastThreshold,
  pullProgress,
  type PullIntent,
} from "../lib/pull-to-refresh.js";

export type PullState = "idle" | "pulling" | "refreshing" | "returning";

export const PULL_RETURN_MS = 240;

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Touch pull-to-refresh for a scroll container. Engages only when the touch
 * starts at scrollTop 0 and the drag is clearly vertical and downward; the
 * content follows with resistance, and releasing past the threshold runs
 * onRefresh (the same handler as the desktop Refresh button).
 */
export function usePullToRefresh(input: {
  scrollerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  refreshing: boolean;
  onRefresh: () => void | Promise<unknown>;
}) {
  const { scrollerRef, enabled, onRefresh } = input;
  const [pull, setPull] = useState(0);
  const [state, setState] = useState<PullState>("idle");
  const refreshingRef = useRef(input.refreshing);
  refreshingRef.current = input.refreshing;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const returnTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (returnTimerRef.current !== null) window.clearTimeout(returnTimerRef.current);
      returnTimerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || !enabled) return;
    let startX = 0;
    let startY = 0;
    let intent: PullIntent | "idle" = "idle";
    let current = 0;
    let tracking = false;

    const clearReturn = () => {
      if (returnTimerRef.current !== null) {
        window.clearTimeout(returnTimerRef.current);
        returnTimerRef.current = null;
      }
    };

    const setOffset = (px: number) => {
      current = px;
      setPull(px);
    };

    const slideBack = () => {
      if (!mountedRef.current) return;
      clearReturn();
      setOffset(0);
      if (reducedMotion()) {
        setState("idle");
        return;
      }
      setState("returning");
      returnTimerRef.current = window.setTimeout(() => {
        returnTimerRef.current = null;
        if (mountedRef.current) setState("idle");
      }, PULL_RETURN_MS);
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || refreshingRef.current || busyRef.current) {
        if (tracking && event.touches.length !== 1) {
          tracking = false;
          if (intent === "pull") slideBack();
          intent = "idle";
        }
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) {
        tracking = false;
        intent = "idle";
        return;
      }
      const t = event.touches[0]!;
      startX = t.clientX;
      startY = t.clientY;
      tracking = el.scrollTop <= 0;
      intent = tracking ? "pending" : "idle";
    };

    const onMove = (event: TouchEvent) => {
      if (!tracking || intent === "reject" || event.touches.length !== 1) return;
      const t = event.touches[0]!;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (intent === "pending") {
        intent = classifyPullIntent({ dx, dy, scrollTop: el.scrollTop });
        if (intent !== "pull") return;
        clearReturn();
        setState("pulling");
      }
      if (dy <= 0) {
        setOffset(0);
        return;
      }
      // Stop the native rubber-band / page drag while we own the pull.
      if (event.cancelable) event.preventDefault();
      setOffset(dampPull(dy));
    };

    const finish = (event: TouchEvent) => {
      if (!tracking) return;
      tracking = false;
      const wasPull = intent === "pull";
      intent = "idle";
      if (!wasPull) return;
      if (event.type !== "touchcancel" && pullPastThreshold(current)) {
        busyRef.current = true;
        setState("refreshing");
        setOffset(PULL_HOLD_PX);
        let result: void | Promise<unknown>;
        try {
          result = onRefreshRef.current();
        } catch {
          result = undefined;
        }
        void Promise.resolve(result)
          .catch(() => undefined)
          .then(() => {
            busyRef.current = false;
            slideBack();
          });
      } else {
        slideBack();
      }
    };

    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", finish, { passive: true });
    el.addEventListener("touchcancel", finish, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", finish);
      el.removeEventListener("touchcancel", finish);
    };
  }, [scrollerRef, enabled]);

  return { pull, state, progress: pullProgress(pull), ready: pullPastThreshold(pull) };
}
