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
    const production = {
      ...base,
      JWT_SECRET: "production-secret-value-32bytes!!",
      HEDERA_OPERATOR_ID: "0.0.1001",
      HEDERA_OPERATOR_KEY: "302e020100300506032b657004220420" + "11".repeat(32),
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
    };
    expect(loadConfig(production).jwtSecret).toBe("production-secret-value-32bytes!!");
    expect(loadConfig(production).hcs.live).toBe(false);
    expect(loadConfig(production).hcs.backend).toBe("postgres");
    expect(loadConfig(production).blobStore).toBe("s3");
    expect(loadConfig(production).exploreIndexerEnabled).toBe(true);
  });

  it("reads explore indexer flags from the provided env object", () => {
    expect(loadConfig({ NODE_ENV: "test" }).exploreIndexerEnabled).toBe(false);
    expect(loadConfig({ NODE_ENV: "development" }).exploreIndexerEnabled).toBe(false);
    expect(
      loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_ENABLED: "true" }).exploreIndexerEnabled,
    ).toBe(true);
    expect(
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
        JWT_SECRET: "production-secret-value-32bytes!!",
        HEDERA_OPERATOR_ID: "0.0.1001",
        HEDERA_OPERATOR_KEY: "prod-operator-key",
        S3_ENDPOINT: "https://s3.example",
        S3_BUCKET: "gram-prod",
        S3_ACCESS_KEY: "prod-access",
        S3_SECRET_KEY: "prod-secret-value",
        EXPLORE_INDEXER_ENABLED: "false",
      }).exploreIndexerEnabled,
    ).toBe(false);
  });

  it("rejects non-positive or non-integer explore interval and cache TTL values", () => {
    expect(loadConfig({ NODE_ENV: "test" }).exploreIndexerIntervalMs).toBe(30_000);
    expect(loadConfig({ NODE_ENV: "test" }).exploreCacheTtlMs).toBe(15 * 60 * 1000);
    expect(
      loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_INTERVAL_MS: "1500" }).exploreIndexerIntervalMs,
    ).toBe(1500);
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_INTERVAL_MS: "0" })).toThrow(
      /EXPLORE_INDEXER_INTERVAL_MS/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_INTERVAL_MS: "-5" })).toThrow(
      /EXPLORE_INDEXER_INTERVAL_MS/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_INTERVAL_MS: "1.5" })).toThrow(
      /EXPLORE_INDEXER_INTERVAL_MS/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_INDEXER_INTERVAL_MS: "nope" })).toThrow(
      /EXPLORE_INDEXER_INTERVAL_MS/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_CACHE_TTL_MS: "0" })).toThrow(
      /EXPLORE_CACHE_TTL_MS/,
    );
    expect(() => loadConfig({ NODE_ENV: "test", EXPLORE_CACHE_TTL_MS: "Infinity" })).toThrow(
      /EXPLORE_CACHE_TTL_MS/,
    );
  });

  it("selects the Postgres relay in production without Hedera operator keys", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
    });
    expect(config.hcs.live).toBe(false);
    expect(config.hcs.backend).toBe("postgres");
    expect(config.hcs.operatorId).toBeNull();
    expect(config.hcs.operatorKey).toBeNull();
    expect(config.blobStore).toBe("s3");
  });

  it("fails fast in production when live HCS is enabled without operator keys", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
        JWT_SECRET: "production-secret-value-32bytes!!",
        HCS_LIVE: "1",
        S3_ENDPOINT: "https://s3.example",
        S3_BUCKET: "gram-prod",
        S3_ACCESS_KEY: "prod-access",
        S3_SECRET_KEY: "prod-secret-value",
      }),
    ).toThrow(/HEDERA_OPERATOR_ID/);
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
        JWT_SECRET: "production-secret-value-32bytes!!",
        HCS_LIVE: "true",
        S3_ENDPOINT: "https://s3.example",
        S3_BUCKET: "gram-prod",
        S3_ACCESS_KEY: "prod-access",
        S3_SECRET_KEY: "prod-secret-value",
      }),
    ).toThrow(/HEDERA_OPERATOR_ID/);
  });

  it("selects Hedera HCS in production only when HCS_LIVE is opted in with operator keys", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
      JWT_SECRET: "production-secret-value-32bytes!!",
      HCS_LIVE: "1",
      HEDERA_OPERATOR_ID: "0.0.1001",
      HEDERA_OPERATOR_KEY: "prod-operator-key",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
    });
    expect(config.hcs.live).toBe(true);
    expect(config.hcs.backend).toBe("hedera");
  });

  it("rejects MemoryBlobStore, default S3 creds, weak JWT, and missing S3 env in production", () => {
    const production = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
    };
    expect(loadConfig({ ...production, HCS_LIVE: "0" }).hcs.backend).toBe("postgres");
    expect(loadConfig({ ...production, HCS_LIVE: "" }).hcs.backend).toBe("postgres");
    expect(loadConfig({ ...production, HCS_LIVE: "FALSE" }).hcs.backend).toBe("postgres");
    expect(loadConfig({ ...production, HCS_LIVE: "True", HEDERA_OPERATOR_ID: "0.0.1001", HEDERA_OPERATOR_KEY: "prod-operator-key" }).hcs.backend).toBe("hedera");
    expect(() => loadConfig({ ...production, BLOB_STORE: "memory" })).toThrow(
      /MemoryBlobStore|FakeHcsRelay/,
    );
    expect(() => loadConfig({ ...production, S3_ENDPOINT: "" })).toThrow(/S3_ENDPOINT/);
    expect(() => loadConfig({ ...production, S3_BUCKET: "" })).toThrow(/S3_BUCKET/);
    expect(() => loadConfig({ ...production, S3_ACCESS_KEY: "gram" })).toThrow(/development defaults/);
    expect(() => loadConfig({ ...production, S3_SECRET_KEY: "gramgram" })).toThrow(
      /development defaults/,
    );
    expect(() => loadConfig({ ...production, JWT_SECRET: DEV_JWT_SECRET })).toThrow(/placeholder/);
    expect(() => loadConfig({ ...production, JWT_SECRET: "too-short" })).toThrow(/32 bytes/);
    const { DATABASE_URL: _, ...missingDb } = production;
    expect(() => loadConfig(missingDb)).toThrow(/DATABASE_URL/);
    const { S3_SECRET_KEY: __, ...missingSecret } = production;
    expect(() => loadConfig(missingSecret)).toThrow(/S3_SECRET_KEY/);
  });

  it("rejects unrecognized HCS_LIVE values instead of defaulting them to false", () => {
    expect(() => loadConfig({ NODE_ENV: "test", HCS_LIVE: "yes" })).toThrow(/HCS_LIVE/);
    expect(() => loadConfig({ NODE_ENV: "test", HCS_LIVE: "no" })).toThrow(/HCS_LIVE/);
    expect(() => loadConfig({ NODE_ENV: "test", HCS_LIVE: "on" })).toThrow(/HCS_LIVE/);
    expect(() => loadConfig({ NODE_ENV: "test", HCS_LIVE: "2" })).toThrow(/HCS_LIVE/);
    expect(loadConfig({ NODE_ENV: "test", HCS_LIVE: "TRUE" }).hcs.live).toBe(false);
    expect(loadConfig({ NODE_ENV: "test" }).hcs.backend).toBe("fake");
  });
});
