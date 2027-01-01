import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let send: () => void;
let beacon: ReturnType<typeof vi.fn>;
const saved: Array<{ target: object; key: string; descriptor?: PropertyDescriptor }> = [];

function define(target: object, key: string, descriptor: PropertyDescriptor) {
  if (!saved.some((s) => s.target === target && s.key === key)) {
    saved.push({ target, key, descriptor: Object.getOwnPropertyDescriptor(target, key) });
  }
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
}

async function reload() {
  vi.resetModules();
  ({ sendFrameDiagnostics: send } = await import("../src/lib/frame-diagnostics.js"));
}

function payload(): Record<string, unknown> {
  return JSON.parse(String(beacon.mock.calls[0]?.[1])) as Record<string, unknown>;
}

beforeEach(async () => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.stubEnv("VITE_GRAM_API_URL", "https://api.example");
  beacon = vi.fn(() => true);
  define(navigator, "sendBeacon", { value: beacon });
  define(navigator, "userAgent", { value: "Mozilla/5.0" });
  await reload();
});

afterEach(() => {
  for (const { target, key, descriptor } of saved.splice(0)) {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  }
  window.history.replaceState(null, "", "/");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("frame diagnostics beacon", () => {
  it("does not send for a normal top-level load", () => {
    window.history.replaceState(null, "", "/?gram_diag=0");
    send();
    expect(beacon).not.toHaveBeenCalled();
  });

  it("sends framed diagnostics without private referrer or wallet data", () => {
    define(window, "top", { get: () => ({}) });
    define(window.location, "ancestorOrigins", {
      value: ["https://mobile.example", "capacitor://localhost"],
    });
    define(document, "referrer", {
      value: "https://mobile.example/private/account?token=secret#fragment",
    });
    define(window, "ethereum", { value: { selectedAddress: "wallet-secret" } });
    define(window, "hashconnect", { value: { accountId: "0.0.12345" } });

    send();

    expect(beacon).toHaveBeenCalledTimes(1);
    expect(beacon.mock.calls[0]?.[0]).toBe("https://api.example/v1/frame-diag");
    expect(payload()).toEqual({
      framed: true,
      ancestorOrigins: ["https://mobile.example", "capacitor://localhost"],
      referrerOrigin: "https://mobile.example",
      userAgent: "Mozilla/5.0",
      ethereum: true,
      hashconnect: true,
      origin: window.location.origin,
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(String(beacon.mock.calls[0]?.[1])).not.toMatch(/secret|0\.0\.12345|private/);
  });

  it("does not send for a top-level HashPack user agent alone", () => {
    define(navigator, "userAgent", { value: "Mozilla HashPack/2.0" });
    send();
    expect(beacon).not.toHaveBeenCalled();

    define(window, "top", { get: () => ({}) });
    send();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(payload()).toMatchObject({ framed: true, userAgent: "Mozilla HashPack/2.0" });
  });

  it.each(["/?gram_diag=1", "/frame-diag.html"])("sends for the top-level diagnostic %s", (url) => {
    window.history.replaceState(null, "", url);
    send();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(payload()).toMatchObject({
      framed: false,
      ancestorOrigins: [],
      referrerOrigin: "",
      ethereum: false,
      hashconnect: false,
    });
  });

  it("sends once per session across reloads", async () => {
    window.history.replaceState(null, "", "/?gram_diag=1");
    send();
    send();
    await reload();
    send();
    expect(beacon).toHaveBeenCalledTimes(1);

    sessionStorage.clear();
    await reload();
    send();
    expect(beacon).toHaveBeenCalledTimes(2);
  });

  it("treats an inaccessible top window as framed", () => {
    define(window, "top", {
      get: () => {
        throw new Error("blocked");
      },
    });
    send();
    expect(payload().framed).toBe(true);
  });

  it("still sends once when session storage is unavailable", () => {
    window.history.replaceState(null, "", "/?gram_diag=1");
    define(window, "sessionStorage", {
      get: () => {
        throw new Error("blocked");
      },
    });
    send();
    send();
    expect(beacon).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the beacon fails", () => {
    window.history.replaceState(null, "", "/?gram_diag=1");
    beacon.mockImplementation(() => {
      throw new Error("failed");
    });
    expect(() => send()).not.toThrow();
  });

  it("is started by the application entry point", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(__dirname, "../src/main.tsx"), "utf8");
    expect(source).toContain("sendFrameDiagnostics();");
  });
});
