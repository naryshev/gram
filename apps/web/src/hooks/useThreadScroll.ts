import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  anchoredScrollTop,
  diffThreadMessages,
  isNearBottom,
  shouldAutoScrollOnNewMessages,
  shouldShowScrollDown,
  type ThreadScrollSnapshot,
} from "../lib/thread-scroll.js";

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export interface ThreadScrollMessage {
  id?: string;
  from: string;
  sentAt?: string;
  text?: string;
}

function snapshotOf(messages: readonly ThreadScrollMessage[], selfId: string | undefined): ThreadScrollSnapshot {
  return {
    keys: messages.map(
      (m, i) => m.id ?? `${m.from}|${m.sentAt ?? ""}|${i}`,
    ),
    own: messages.map((m) => Boolean(selfId) && m.from === selfId),
  };
}

/**
 * Keeps a message log pinned to the latest message when appropriate.
 * - Opening a thread lands on the newest message before paint (no visible jump),
 *   and stays there while history loads, as long as the reader hasn't scrolled up.
 * - Older history prepended while scrolled up keeps the current anchor.
 * - New incoming messages scroll only if the reader is near the bottom; otherwise
 *   they add to the unread count on the scroll-down caret.
 * - Own sends always scroll to the bottom.
 */
export function useThreadScroll(input: {
  threadKey: string | null | undefined;
  messages: readonly ThreadScrollMessage[];
  selfId: string | undefined;
  /**
   * When the page already owns scroll-to-bottom-on-open and stick-to-bottom
   * (ChatsPage, PR #87), pass its log ref and at-bottom ref. This hook then
   * only adds the caret, the unread count, tap-to-bottom, anchor preservation
   * and always-scroll on own sends.
   */
  external?: {
    logRef: RefObject<HTMLDivElement | null>;
    stickToBottom: RefObject<boolean>;
  };
}) {
  const { threadKey, messages, selfId, external } = input;
  const ownLogRef = useRef<HTMLDivElement | null>(null);
  const logRef = external?.logRef ?? ownLogRef;
  const ownPinnedRef = useRef(true);
  const pinnedRef = external?.stickToBottom ?? ownPinnedRef;
  const managed = !external;
  const nearBottomRef = useRef(true);
  const prevRef = useRef<{ threadKey: string | null | undefined; snap: ThreadScrollSnapshot } | null>(null);
  const lastHeightRef = useRef(0);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [unreadBelow, setUnreadBelow] = useState(0);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = logRef.current;
    if (!el) return;
    const top = el.scrollHeight;
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      el.scrollTo({ top, behavior: "smooth" });
    } else {
      el.scrollTop = top;
    }
    lastHeightRef.current = el.scrollHeight;
  }, []);

  const syncFromScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    const near = isNearBottom(el);
    nearBottomRef.current = near;
    // With external ownership the page's onScroll decides stick-to-bottom.
    if (managed) pinnedRef.current = near;
    setShowScrollDown(shouldShowScrollDown(el));
    if (near) setUnreadBelow(0);
  }, []);

  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    const onScroll = () => {
      syncFromScroll();
      lastHeightRef.current = el.scrollHeight;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        // Composer, keyboard or image size changes: stay pinned if we were at the bottom.
        if (managed && pinnedRef.current) scrollToBottom("auto");
        else syncFromScroll();
      });
      observer.observe(el);
      for (const child of Array.from(el.children)) observer.observe(child);
    }
    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [scrollToBottom, syncFromScroll, threadKey, managed]);

  useLayoutEffect(() => {
    const el = logRef.current;
    const snap = snapshotOf(messages, selfId);
    const prev = prevRef.current;
    prevRef.current = { threadKey, snap };
    if (!el) return;

    if (!prev || prev.threadKey !== threadKey) {
      pinnedRef.current = true;
      nearBottomRef.current = true;
      setUnreadBelow(0);
      setShowScrollDown(false);
      if (managed) scrollToBottom("auto");
      else lastHeightRef.current = el.scrollHeight;
      return;
    }

    const change = diffThreadMessages(prev.snap, snap);
    if (change.replaced) {
      if (managed && pinnedRef.current) scrollToBottom("auto");
      lastHeightRef.current = el.scrollHeight;
      return;
    }

    if (change.prepended > 0 && !pinnedRef.current) {
      el.scrollTop = anchoredScrollTop(el.scrollTop, lastHeightRef.current, el.scrollHeight);
    }

    if (change.appended > 0) {
      const auto = shouldAutoScrollOnNewMessages({
        nearBottom: pinnedRef.current || nearBottomRef.current,
        ownMessage: change.appendedOwn > 0,
      });
      if (auto) {
        const wasPinned = pinnedRef.current;
        pinnedRef.current = true;
        nearBottomRef.current = true;
        setUnreadBelow(0);
        // External owner already sticks to the bottom when it was pinned.
        if (managed || !wasPinned) {
          scrollToBottom(change.appendedOwn > 0 && !prefersReducedMotion() ? "smooth" : "auto");
        }
      } else if (change.appendedIncoming > 0) {
        setUnreadBelow((n) => n + change.appendedIncoming);
      }
    } else if (managed && pinnedRef.current) {
      // History finished loading, edits, receipts: keep the latest message in view.
      scrollToBottom("auto");
    }

    lastHeightRef.current = el.scrollHeight;
    setShowScrollDown(shouldShowScrollDown(el));
  }, [messages, threadKey, selfId, scrollToBottom, managed]);

  const jumpToLatest = useCallback(() => {
    pinnedRef.current = true;
    nearBottomRef.current = true;
    setUnreadBelow(0);
    scrollToBottom(prefersReducedMotion() ? "auto" : "smooth");
    setShowScrollDown(false);
  }, [scrollToBottom]);

  return { logRef: logRef as RefObject<HTMLDivElement | null>, showScrollDown, unreadBelow, jumpToLatest };
}
