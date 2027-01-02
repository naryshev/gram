import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { setupApi } from "./helpers.js";

describe("GRAM_VERIFY fixture", () => {
  it("is disabled by default in test", () => {
    expect(loadConfig({ NODE_ENV: "test" }).verifyEnabled).toBe(false);
  });

  it("can be enabled in development and test", () => {
    expect(loadConfig({ NODE_ENV: "development", GRAM_VERIFY: "1" }).verifyEnabled).toBe(true);
    expect(loadConfig({ NODE_ENV: "test", GRAM_VERIFY: "1" }).verifyEnabled).toBe(true);
  });

  it("is rejected outside development and test", () => {
    expect(() =>
      loadConfig({
        NODE_ENV: "production",
        GRAM_VERIFY: "1",
        DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
        JWT_SECRET: "production-secret-value-32bytes!!",
        S3_ENDPOINT: "https://s3.example",
        S3_BUCKET: "gram-prod",
        S3_ACCESS_KEY: "prod-access",
        S3_SECRET_KEY: "prod-secret-value",
      }),
    ).toThrow(/GRAM_VERIFY/);
  });
});

describe("verify routes", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;
  const previous = process.env.GRAM_VERIFY;

  beforeAll(async () => {
    process.env.GRAM_VERIFY = "1";
    ctx = await setupApi();
  });

  afterAll(async () => {
    if (previous === undefined) delete process.env.GRAM_VERIFY;
    else process.env.GRAM_VERIFY = previous;
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  it("seeds a synthetic account key and serves it back", async () => {
    const keyHex = "11".repeat(32);
    const seeded = await ctx!.app.inject({
      method: "POST",
      url: "/v1/verify/account-keys",
      payload: { account: "0.0.910001", keyHex },
    });
    expect(seeded.statusCode).toBe(200);
    const lookup = await ctx!.app.inject({
      method: "GET",
      url: "/v1/verify/accounts/0.0.910001",
    });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({
      accountId: "0.0.910001",
      keyType: "ED25519",
      keyHex,
    });
  });

  it("is absent when GRAM_VERIFY is unset", async () => {
    const previousFlag = process.env.GRAM_VERIFY;
    delete process.env.GRAM_VERIFY;
    const closed = ctx;
    ctx = undefined;
    await closed?.app.close();
    await closed?.sql.end({ timeout: 5 });
    const plain = await setupApi();
    try {
      const response = await plain.app.inject({ method: "GET", url: "/v1/verify/status" });
      expect(response.statusCode).toBe(404);
    } finally {
      await plain.app.close();
      await plain.sql.end({ timeout: 5 });
      if (previousFlag === undefined) delete process.env.GRAM_VERIFY;
      else process.env.GRAM_VERIFY = previousFlag;
    }
  });
});
