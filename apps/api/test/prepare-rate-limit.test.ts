import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rateLimiter } from "../src/rate-limit.js";
import { generateAccountKey, generateDevice, setupApi } from "./helpers.js";

describe("CB-10: /v1/devices/prepare per-account and shared-IP rate limits", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  it("allows >5 distinct accounts behind a shared IP to prepare devices without 429", async () => {
    rateLimiter.reset();
    const sharedIp = "10.50.1.10";
    for (let i = 0; i < 8; i++) {
      const account = `0.0.${Date.now()}${i}`;
      const wallet = generateAccountKey();
      api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
      const device = generateDevice();
      const res = await api().app.inject({
        method: "POST",
        url: "/v1/devices/prepare",
        remoteAddress: sharedIp,
        payload: { account, devicePk: device.devicePk },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
  });

  it("still enforces per-account (20/hr) and per-IP (30/hr) caps with Retry-After", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}99`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    for (let i = 0; i < 20; i++) {
      rateLimiter.hit(`prepare:acct:${account}`, 20, 60 * 60 * 1000);
    }
    const limited = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      remoteAddress: "10.50.2.1",
      payload: { account, devicePk: generateDevice().devicePk },
    });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

    const floodIp = "10.50.2.2";
    for (let i = 0; i < 30; i++) {
      rateLimiter.hit(`prepare:ip:${floodIp}`, 30, 60 * 60 * 1000);
    }
    const ipLimited = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      remoteAddress: floodIp,
      payload: { account: `0.0.${Date.now()}98`, devicePk: generateDevice().devicePk },
    });
    expect(ipLimited.statusCode).toBe(429);
    expect(Number(ipLimited.headers["retry-after"])).toBeGreaterThan(0);
  });
});
