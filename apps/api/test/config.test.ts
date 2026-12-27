import { describe, expect, it } from "vitest";
import { DEV_DATABASE_URL, DEV_JWT_SECRET, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("reads values from the provided env object, not process.env", () => {
    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "process-env-secret-must-not-be-used-here";
    try {
      const config = loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://example/db",
        JWT_SECRET: "provided-env-secret-value-32bytes!",
      });
      expect(config.databaseUrl).toBe("postgres://example/db");
      expect(config.jwtSecret).toBe("provided-env-secret-value-32bytes!");
    } finally {
      if (previous === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previous;
    }
  });

  it("allows development fallbacks only for development and test", () => {
    expect(loadConfig({ NODE_ENV: "development" }).jwtSecret).toBe(DEV_JWT_SECRET);
    expect(loadConfig({ NODE_ENV: "test" }).databaseUrl).toBe(DEV_DATABASE_URL);
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/DATABASE_URL|JWT_SECRET/);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL|JWT_SECRET/);
  });

  it("fails fast in production for a missing, placeholder, or short JWT secret", () => {
    const base = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
    };
    expect(() => loadConfig(base)).toThrow(/JWT_SECRET/);
    expect(() => loadConfig({ ...base, JWT_SECRET: DEV_JWT_SECRET })).toThrow(/placeholder/);
    expect(() => loadConfig({ ...base, JWT_SECRET: "too-short" })).toThrow(/32 bytes/);
    expect(
      loadConfig({
        ...base,
        JWT_SECRET: "production-secret-value-32bytes!!",
        HCS_LIVE: "0",
      }).jwtSecret,
    ).toBe("production-secret-value-32bytes!!");
  });

  it("fails fast in production when live HCS is enabled without operator keys", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
        JWT_SECRET: "production-secret-value-32bytes!!",
      }),
    ).toThrow(/HEDERA_OPERATOR_ID/);
  });
});
