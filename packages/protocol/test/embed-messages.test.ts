import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EMBED_MAX_BYTES,
  embedMessageBytes,
  hostMayReceive,
  parseHostMessage,
  parseWidgetEvent,
  stripControlChars,
  unverifiedContextLabel,
} from "../src/embed-messages.js";

const open = { gram: "embed", v: 1, type: "open", peer: "0.0.12345" };
const context = { kind: "listing", id: "abc-1", title: "Bike" };

describe("parseHostMessage", () => {
  it("accepts open, setTheme and close", () => {
    expect(parseHostMessage(open)).toEqual(open);
    expect(parseHostMessage({ ...open, context })).toEqual({ ...open, context });
    expect(parseHostMessage({ gram: "embed", v: 1, type: "setTheme", theme: "dark" })).toEqual({
      gram: "embed",
      v: 1,
      type: "setTheme",
      theme: "dark",
    });
    expect(parseHostMessage({ gram: "embed", v: 1, type: "close" })).toEqual({
      gram: "embed",
      v: 1,
      type: "close",
    });
  });

  it("rejects unknown types, extra fields, and wrong versions", () => {
    expect(parseHostMessage({ ...open, type: "send" })).toBeNull();
    expect(parseHostMessage({ ...open, extra: true })).toBeNull();
    expect(parseHostMessage({ ...open, v: 2 })).toBeNull();
    expect(parseHostMessage({ ...open, gram: "chat" })).toBeNull();
    expect(parseHostMessage({ gram: "embed", v: 1, type: "close", peer: "0.0.1" })).toBeNull();
    expect(parseHostMessage({ gram: "embed", v: 1, type: "setTheme", theme: "system" })).toBeNull();
  });

  it("rejects peers and context that miss the contract regexes", () => {
    expect(parseHostMessage({ ...open, peer: "0.0.0" })).toBeNull();
    expect(parseHostMessage({ ...open, peer: "0.0.012" })).toBeNull();
    expect(parseHostMessage({ ...open, peer: "0.1.1" })).toBeNull();
    expect(parseHostMessage({ ...open, peer: "0.0.1" + "0".repeat(16) })).toBeNull();
    expect(parseHostMessage({ ...open, context: { ...context, kind: "Listing" } })).toBeNull();
    expect(parseHostMessage({ ...open, context: { ...context, id: "" } })).toBeNull();
    expect(parseHostMessage({ ...open, context: { ...context, title: "x".repeat(81) } })).toBeNull();
    expect(parseHostMessage({ ...open, context: { ...context, title: "no\n" } })).toBeNull();
    expect(parseHostMessage({ ...open, context: { ...context, extra: "x" } })).toBeNull();
  });

  it("rejects messages over 2 KB", () => {
    const huge = { ...open, context: { ...context, title: "t".repeat(80), id: "i".repeat(64) } };
    expect(embedMessageBytes(huge)!).toBeLessThanOrEqual(EMBED_MAX_BYTES);
    const over = { gram: "embed", v: 1, type: "open", peer: "0.0.1", pad: "x".repeat(2100) };
    expect(parseHostMessage(over)).toBeNull();
  });

  it("checks gram and v before measuring bytes", () => {
    let touched = false;
    const foreign = {
      gram: "chat",
      v: 1,
      type: "open",
      get pad() {
        touched = true;
        return "x";
      },
    };
    expect(parseHostMessage(foreign)).toBeNull();
    expect(embedMessageBytes(foreign)).toBeNull();
    expect(touched).toBe(false);

    const wrongVersion = {
      gram: "embed",
      v: 2,
      type: "close",
      get pad() {
        touched = true;
        return "x";
      },
    };
    expect(parseHostMessage(wrongVersion)).toBeNull();
    expect(parseWidgetEvent(wrongVersion)).toBeNull();
    expect(touched).toBe(false);
  });

  it("fuzzes host messages and never throws", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(() => parseHostMessage(value)).not.toThrow();
        const parsed = parseHostMessage(value);
        if (parsed) expect(parseHostMessage(parsed)).toEqual(parsed);
      }),
      { numRuns: 200 },
    );
  });
});

describe("stripControlChars", () => {
  it("strips C0, DEL, C1, and bidi marks from labels", () => {
    const raw =
      "A\u0000B\u001fC\u007fD\u0080E\u009fF\u061cG\u200eH\u200fI\u202aJ\u202eK\u2066L\u2069M";
    expect(stripControlChars(raw)).toBe("ABCDEFGHIJKLM");
    expect(unverifiedContextLabel("Shop\u202e", "Bike\u2066")).toBe(
      "From Shop, unverified: Bike",
    );
  });
});

describe("parseWidgetEvent", () => {
  it("accepts the content-free widget events", () => {
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "ready" })).toEqual({
      gram: "embed",
      v: 1,
      type: "ready",
    });
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "consentRequired" })).toBeTruthy();
    expect(
      parseWidgetEvent({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 3 }),
    ).toEqual({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 3 });
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "threadOpened", peer: "0.0.9" })).toBeTruthy();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "resize", h: 120 })).toBeTruthy();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "error", code: "RATE_LIMITED" })).toBeTruthy();
  });

  it("rejects unknown types, extra fields, and out-of-range values", () => {
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "ready", v2: 1 })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1000 })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "state", signedIn: 1, unread: 0 })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "resize", h: 119 })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "resize", h: 2001 })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "error", code: "NOPE" })).toBeNull();
    expect(parseWidgetEvent({ gram: "embed", v: 1, type: "threadOpened", peer: "0.0.0" })).toBeNull();
    expect(
      parseWidgetEvent({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1, text: "hi" }),
    ).toBeNull();
    expect(
      parseWidgetEvent({
        gram: "embed",
        v: 1,
        type: "threadOpened",
        peer: "0.0.9",
        conversationId: "topic-1",
      }),
    ).toBeNull();
  });

  it("enforces the 2 KB cap on widget events", () => {
    const over = { gram: "embed", v: 1, type: "error", code: "INTERNAL", pad: "x".repeat(2100) };
    expect(parseWidgetEvent(over)).toBeNull();
  });

  it("hides origin and app errors from the host and gates pre-consent events", () => {
    const origin = parseWidgetEvent({ gram: "embed", v: 1, type: "error", code: "ORIGIN_NOT_ALLOWED" })!;
    const app = parseWidgetEvent({ gram: "embed", v: 1, type: "error", code: "APP_NOT_APPROVED" })!;
    const state = parseWidgetEvent({ gram: "embed", v: 1, type: "state", signedIn: false, unread: 0 })!;
    const ready = parseWidgetEvent({ gram: "embed", v: 1, type: "ready" })!;
    expect(hostMayReceive(origin, true)).toBe(false);
    expect(hostMayReceive(app, false)).toBe(false);
    expect(hostMayReceive(state, false)).toBe(false);
    expect(hostMayReceive(state, true)).toBe(true);
    expect(hostMayReceive(ready, false)).toBe(true);
  });

  it("fuzzes widget events and never throws", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(() => parseWidgetEvent(value)).not.toThrow();
        const parsed = parseWidgetEvent(value);
        if (parsed) expect(parseWidgetEvent(parsed)).toEqual(parsed);
      }),
      { numRuns: 200 },
    );
  });
});
