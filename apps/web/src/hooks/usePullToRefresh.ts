import { useEffect, useRef, useState, type RefObject } from "react";
import {
  PULL_HOLD_PX,
  classifyPullIntent,
  dampPull,
  pullPastThreshold,
  pullProgress,
  type PullIntent,
} from "../lib/pull-to-refresh.js";

export type PullState = "idle" | "pulling" | "refreshing";

/**
 * Touch pull-to-refresh for a scroll container. Engages only when the touch
 * starts at scrollTop 0 and the drag is clearly vertical and downward; the
 * content follows with resistance, and releasing past the threshold runs
 * onRefresh (the same handler as the Refresh button).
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
  const pulledRefreshRef = useRef(false);

  // When a pull-triggered refresh finishes, release the held spinner.
  useEffect(() => {
    if (!input.refreshing && pulledRefreshRef.current && state === "refreshing") {
      pulledRefreshRef.current = false;
      setState("idle");
      setPull(0);
    }
  }, [input.refreshing, state]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || !enabled) return;
    let startX = 0;
    let startY = 0;
    let intent: PullIntent | "idle" = "idle";
    let current = 0;
    let tracking = false;

    const setOffset = (px: number) => {
      current = px;
      setPull(px);
    };

    const onStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || refreshingRef.current) return;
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

    const finish = () => {
      if (!tracking) return;
      tracking = false;
      const wasPull = intent === "pull";
      intent = "idle";
      if (!wasPull) return;
      if (pullPastThreshold(current)) {
        pulledRefreshRef.current = true;
        setState("refreshing");
        setOffset(PULL_HOLD_PX);
        void Promise.resolve(onRefreshRef.current()).catch(() => undefined);
        // If the handler bailed out synchronously (already refreshing), release soon.
        window.setTimeout(() => {
          if (pulledRefreshRef.current && !refreshingRef.current) {
            pulledRefreshRef.current = false;
            setState("idle");
            setPull(0);
          }
        }, 400);
      } else {
        setState("idle");
        setOffset(0);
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
