import { describe, expect, it } from "vitest";
import {
  PULL_THRESHOLD_PX,
  classifyPullIntent,
  dampPull,
  pullPastThreshold,
  pullProgress,
  rawForDamped,
} from "../src/lib/pull-to-refresh.js";
import {
  anchoredScrollTop,
  diffThreadMessages,
  isNearBottom,
  shouldAutoScrollOnNewMessages,
  shouldShowScrollDown,
} from "../src/lib/thread-scroll.js";

describe("pull-to-refresh threshold", () => {
  it("damps the drag and never exceeds the cap", () => {
    expect(dampPull(0)).toBe(0);
    expect(dampPull(-40)).toBe(0);
    expect(dampPull(40)).toBeLessThan(40);
    expect(dampPull(80)).toBeGreaterThan(dampPull(40));
    expect(dampPull(5000)).toBeLessThanOrEqual(120);
  });

  it("needs a deep pull of about 70px damped to trigger", () => {
    const raw = rawForDamped(PULL_THRESHOLD_PX);
    expect(raw).toBeGreaterThan(PULL_THRESHOLD_PX);
    expect(pullPastThreshold(dampPull(raw - 2))).toBe(false);
    expect(pullPastThreshold(dampPull(raw + 2))).toBe(true);
    expect(pullPastThreshold(30)).toBe(false);
    expect(pullProgress(35)).toBeCloseTo(0.5);
  });

  it("ignores small drags until the slop is passed", () => {
    expect(classifyPullIntent({ dx: 2, dy: 5, scrollTop: 0 })).toBe("pending");
  });

  it("accepts a clear downward pull only at the top", () => {
    expect(classifyPullIntent({ dx: 3, dy: 30, scrollTop: 0 })).toBe("pull");
    expect(classifyPullIntent({ dx: 3, dy: 30, scrollTop: 12 })).toBe("reject");
  });

  it("rejects horizontal swipes, diagonal swipes and upward drags", () => {
    expect(classifyPullIntent({ dx: 40, dy: 6, scrollTop: 0 })).toBe("reject");
    expect(classifyPullIntent({ dx: 30, dy: 32, scrollTop: 0 })).toBe("reject");
    expect(classifyPullIntent({ dx: 0, dy: -30, scrollTop: 0 })).toBe("reject");
  });
});

describe("thread scroll rules", () => {
  const view = (scrollTop: number) => ({ scrollTop, scrollHeight: 3000, clientHeight: 600 });

  it("shows the caret only when more than about one screen above the bottom", () => {
    expect(shouldShowScrollDown(view(2400))).toBe(false); // at bottom
    expect(shouldShowScrollDown(view(1900))).toBe(false); // 500px up, under one screen
    expect(shouldShowScrollDown(view(1700))).toBe(true); // 700px up
  });

  it("treats within 80px of the bottom as near the bottom", () => {
    expect(isNearBottom(view(2330))).toBe(true);
    expect(isNearBottom(view(2300))).toBe(false);
  });

  it("auto-scrolls new messages only near the bottom, own sends always", () => {
    expect(shouldAutoScrollOnNewMessages({ nearBottom: true, ownMessage: false })).toBe(true);
    expect(shouldAutoScrollOnNewMessages({ nearBottom: false, ownMessage: false })).toBe(false);
    expect(shouldAutoScrollOnNewMessages({ nearBottom: false, ownMessage: true })).toBe(true);
  });

  it("counts appended incoming messages and prepended history", () => {
    const prev = { keys: ["b", "c"], own: [false, true] };
    const appended = diffThreadMessages(prev, { keys: ["b", "c", "d", "e"], own: [false, true, false, true] });
    expect(appended).toMatchObject({ appended: 2, appendedIncoming: 1, appendedOwn: 1, prepended: 0 });
    const prepended = diffThreadMessages(prev, { keys: ["x", "a", "b", "c"], own: [false, false, false, true] });
    expect(prepended).toMatchObject({ prepended: 2, appended: 0 });
  });

  it("keeps the anchor when older history is prepended", () => {
    expect(anchoredScrollTop(120, 1000, 1600)).toBe(720);
  });
});
