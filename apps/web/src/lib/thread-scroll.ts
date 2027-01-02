/**
 * Thread scroll rules (pure, unit-tested): land on the latest message, keep the
 * anchor when older history is prepended, show the scroll-down caret, count
 * unread messages that arrive while scrolled up, and auto-scroll only when the
 * reader is already near the bottom (own sends always scroll).
 */

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Within this distance of the bottom the reader counts as "at the bottom". */
export const NEAR_BOTTOM_PX = 80;

export function distanceFromBottom(m: ScrollMetrics): number {
  return Math.max(0, m.scrollHeight - m.clientHeight - m.scrollTop);
}

export function isNearBottom(m: ScrollMetrics, slack = NEAR_BOTTOM_PX): boolean {
  return distanceFromBottom(m) <= slack;
}

/** Show the caret once the reader is more than about one screen above the bottom. */
export function shouldShowScrollDown(m: ScrollMetrics): boolean {
  if (m.clientHeight <= 0) return false;
  return distanceFromBottom(m) > m.clientHeight;
}

export function shouldAutoScrollOnNewMessages(input: {
  nearBottom: boolean;
  ownMessage: boolean;
}): boolean {
  return input.ownMessage || input.nearBottom;
}

export interface ThreadScrollSnapshot {
  keys: string[];
  own: boolean[];
}

export interface ThreadScrollChange {
  /** Older messages were inserted above the previously first message. */
  prepended: number;
  /** New messages after the previously last message. */
  appended: number;
  appendedOwn: number;
  appendedIncoming: number;
  /** The lists share no messages (thread replaced). */
  replaced: boolean;
}

export function diffThreadMessages(
  prev: ThreadScrollSnapshot | null,
  next: ThreadScrollSnapshot,
): ThreadScrollChange {
  const none: ThreadScrollChange = {
    prepended: 0,
    appended: 0,
    appendedOwn: 0,
    appendedIncoming: 0,
    replaced: false,
  };
  if (!prev || prev.keys.length === 0) return none;
  const prevSet = new Set(prev.keys);
  const firstIdx = next.keys.indexOf(prev.keys[0]!);
  const lastIdx = next.keys.lastIndexOf(prev.keys[prev.keys.length - 1]!);
  if (firstIdx < 0 && lastIdx < 0) return { ...none, replaced: true };
  let prepended = 0;
  if (firstIdx > 0) {
    for (let i = 0; i < firstIdx; i++) if (!prevSet.has(next.keys[i]!)) prepended++;
  }
  let appended = 0;
  let appendedOwn = 0;
  let appendedIncoming = 0;
  if (lastIdx >= 0) {
    for (let i = lastIdx + 1; i < next.keys.length; i++) {
      if (prevSet.has(next.keys[i]!)) continue;
      appended++;
      if (next.own[i]) appendedOwn++;
      else appendedIncoming++;
    }
  }
  return { prepended, appended, appendedOwn, appendedIncoming, replaced: false };
}

/** Keep the same content in view after older messages are prepended above it. */
export function anchoredScrollTop(
  prevScrollTop: number,
  prevScrollHeight: number,
  nextScrollHeight: number,
): number {
  return prevScrollTop + (nextScrollHeight - prevScrollHeight);
}
