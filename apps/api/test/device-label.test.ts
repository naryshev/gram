import { describe, expect, it } from "vitest";
import {
  deriveDeviceLabelFromRequest,
  resolveDeviceLabel,
  sanitizeDeviceLabel,
} from "../src/directory/device-label.js";
import { resolveInviteExpiry } from "../src/invites/service.js";
import { HttpError } from "../src/errors.js";

const CHROME_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

describe("device labels", () => {
  it("derives a coarse browser and OS label and never keeps the raw User-Agent", () => {
    const label = deriveDeviceLabelFromRequest({
      "user-agent": CHROME_WINDOWS,
      "cf-ipcity": "Los%20Angeles",
      "cf-ipcountry": "US",
    });
    expect(label).toBe("Chrome on Windows · Los Angeles, US");
    expect(label).not.toContain("Mozilla");
    expect(label).not.toContain("AppleWebKit");
    expect(label).not.toContain(CHROME_WINDOWS);
  });

  it("sanitizes client labels and strips IP addresses", () => {
    expect(sanitizeDeviceLabel("  Pixel phone  ")).toBe("Pixel phone");
    expect(sanitizeDeviceLabel("office 203.0.113.10 laptop")).toBe("office laptop");
    expect(sanitizeDeviceLabel("2001:db8::1")).toBeNull();
    expect(sanitizeDeviceLabel("bad\u0000label")).toBe("badlabel");
    expect(resolveDeviceLabel({ clientLabel: "Safari on iOS", headers: { "user-agent": CHROME_WINDOWS } })).toBe(
      "Safari on iOS",
    );
  });

  it("returns null when neither a client label nor request hints exist", () => {
    expect(deriveDeviceLabelFromRequest({})).toBeNull();
    expect(resolveDeviceLabel({})).toBeNull();
  });
});

describe("invite expiry", () => {
  it("defaults to 72 hours and rejects expired or overlong values", () => {
    const now = Date.parse("2026-12-28T00:00:00.000Z");
    expect(resolveInviteExpiry({}, now).toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(() => resolveInviteExpiry({ expiresAt: "2026-12-27T00:00:00.000Z" }, now)).toThrow(HttpError);
    expect(() => resolveInviteExpiry({ ttlSeconds: 0 }, now)).toThrow(HttpError);
    expect(() =>
      resolveInviteExpiry({ expiresAt: "2027-02-01T00:00:00.000Z" }, now),
    ).toThrow(HttpError);
  });
});
