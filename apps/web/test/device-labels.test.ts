import { describe, expect, it } from "vitest";
import {
  detectBrowserOsLabel,
  deviceDisplayName,
  formatLinkedDate,
  readServerDeviceLabel,
  shortenDeviceId,
  timezoneRegionLabel,
} from "../src/lib/devices.js";

describe("generic device labels", () => {
  it("detects a clean browser and OS label from the user agent", () => {
    expect(
      detectBrowserOsLabel(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome on Windows");
    expect(
      detectBrowserOsLabel(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iPhone");
    expect(
      detectBrowserOsLabel(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:132.0) Gecko/20100101 Firefox/132.0",
      ),
    ).toBe("Firefox on macOS");
    expect(detectBrowserOsLabel("UnknownAgent/1.0")).toBe("Desktop browser");
  });

  it("derives a coarse timezone city without geolocation", () => {
    expect(timezoneRegionLabel("America/Los_Angeles")).toBe("Los Angeles");
    expect(timezoneRegionLabel("Europe/Paris")).toBe("Paris");
    expect(timezoneRegionLabel("UTC")).toBe("UTC");
  });

  it("prefers a server deviceLabel and otherwise builds a current-device label", () => {
    expect(
      deviceDisplayName({
        current: true,
        deviceId: "77e86bbca72e5705",
        deviceLabel: "Work laptop",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("Work laptop");
    expect(
      deviceDisplayName({
        current: true,
        deviceId: "77e86bbca72e5705",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        timeZone: "America/Los_Angeles",
      }),
    ).toBe("Chrome on Windows · Los Angeles");
    expect(
      deviceDisplayName({
        current: false,
        deviceId: "77e86bbca72e5705",
      }),
    ).toBe("Linked device");
  });

  it("reads deviceLabel from server payloads and falls back to label", () => {
    expect(readServerDeviceLabel({ deviceLabel: "Chrome on Windows", label: "ignored" })).toBe(
      "Chrome on Windows",
    );
    expect(readServerDeviceLabel({ label: "Work laptop" })).toBe("Work laptop");
    expect(readServerDeviceLabel({ deviceLabel: null, label: "  " })).toBeUndefined();
  });

  it("shortens a device id into a compact badge", () => {
    expect(shortenDeviceId("77e86bbca72e5705")).toBe("77e8…5705");
  });

  it("formats a Hedera consensus timestamp as a readable linked date", () => {
    const formatted = formatLinkedDate("1798394899.460000000");
    const expected = new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(new Date(1798394899 * 1000));
    expect(formatted).toBe(`Linked ${expected}`);
    expect(formatted).not.toContain("1798394899");
    expect(formatted).toMatch(/^Linked [A-Z][a-z]{2} \d{1,2}, 2026$/);
  });
});
