import { describe, expect, it } from "vitest";
import { decodeAppMessage, encodeAppMessage } from "../src/app-message.js";
import type { AppMessage } from "../src/types.js";

const id = "018f0000-0000-7000-8000-000000000001";

describe("application messages", () => {
  it("pads text to 128 bytes and rejects an unknown ctl op", () => {
    const message: AppMessage = { v: 1, t: "text", id, body: "hello", re: null };
    const bytes = encodeAppMessage(message);
    expect(bytes.length % 128).toBe(0);
    expect(decodeAppMessage(bytes)).toEqual(message);
    const ctl = encodeAppMessage({ v: 1, t: "ctl", id, op: "policy.update" });
    expect(decodeAppMessage(ctl)?.t).toBe("ctl");
    const raw = new TextDecoder().decode(ctl).trimEnd();
    const opened = raw.replace("policy.update", "kick");
    const padded = new Uint8Array(128);
    padded.set(new TextEncoder().encode(opened));
    padded.fill(0x20, opened.length);
    expect(decodeAppMessage(padded)).toBeNull();
  });
});
