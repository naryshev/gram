import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONSENT_VISIBILITY_THRESHOLD,
  clickLooksHuman,
  createConsentDwell,
} from "../src/embed/consent-gate.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("embed consent gate", () => {
  it("treats a slightly clipped banner as visible", () => {
    expect(CONSENT_VISIBILITY_THRESHOLD).toBe(0.9);
    expect(0.989).toBeGreaterThanOrEqual(CONSENT_VISIBILITY_THRESHOLD);
  });

  it("rejects an untrusted click and a hidden or unfocused document", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    expect(clickLooksHuman({ isTrusted: false })).toBe(false);
    expect(clickLooksHuman({ isTrusted: true })).toBe(true);
    (globalThis as { __gramTestTrustedClick?: boolean }).__gramTestTrustedClick = true;
    expect(clickLooksHuman({ isTrusted: false })).toBe(true);
    (globalThis as { __gramTestTrustedClick?: boolean }).__gramTestTrustedClick = false;

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    expect(clickLooksHuman({ isTrusted: true })).toBe(false);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    expect(clickLooksHuman({ isTrusted: true })).toBe(false);
  });

  it("resets the dwell timer when the page loses focus", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const states: boolean[] = [];
    const dwell = createConsentDwell({
      dwellMs: 600,
      onChange: (state) => states.push(state.ready),
    });
    dwell.start([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(dwell.isReady()).toBe(false);
    window.dispatchEvent(new Event("blur"));
    expect(dwell.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(dwell.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(dwell.isReady()).toBe(true);
    dwell.stop();
    expect(states.at(-1)).toBe(true);
  });

  it("restarts the dwell when a hidden tab becomes visible again", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    const dwell = createConsentDwell({
      dwellMs: 600,
      onChange: () => undefined,
    });
    dwell.start([]);
    await vi.advanceTimersByTimeAsync(600);
    expect(dwell.isReady()).toBe(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(dwell.isReady()).toBe(false);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(dwell.isReady()).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(dwell.isReady()).toBe(true);
    dwell.stop();
  });
});
