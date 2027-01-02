import { encodeBase64Url } from "@gram/protocol";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyPackages } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import { generateDevice, insertActiveDevice, setupApi, signAuthText } from "./helpers.js";

describe("PUT /v1/keypackages concurrency and atomicity", () => {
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

  async function issueAccess(account: string, device: ReturnType<typeof generateDevice>) {
    const ch = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    expect(ch.statusCode).toBe(200);
    const issued = ch.json() as { nonce: string; text: string };
    const tok = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(tok.statusCode).toBe(200);
    return (tok.json() as { access: string }).access;
  }

  it("handles concurrent lastResort uploads without 500 unique-index collisions", async () => {
    const account = `0.0.${Date.now()}1`;
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);
    const access = await issueAccess(account, device);

    const makeBlob = (n: number) => encodeBase64Url(Uint8Array.from([1, 2, 3, n & 0xff]));
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        api().app.inject({
          method: "PUT",
          url: "/v1/keypackages",
          headers: { authorization: `Bearer ${access}` },
          payload: {
            packages: [makeBlob(idx * 2), makeBlob(idx * 2 + 1)],
            lastResort: true,
          },
        }),
      ),
    );

    for (const res of responses) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ stored: 2 });
    }

    const lastResortRows = await api()
      .db.select()
      .from(keyPackages)
      .where(
        and(
          eq(keyPackages.account, account),
          eq(keyPackages.deviceId, device.deviceId),
          eq(keyPackages.lastResort, true),
          isNull(keyPackages.claimedAt),
        ),
      );
    expect(lastResortRows).toHaveLength(1);

    const countRes = await api().app.inject({
      method: "GET",
      url: "/v1/keypackages/count",
      headers: { authorization: `Bearer ${access}` },
    });
    expect(countRes.statusCode).toBe(200);
    expect((countRes.json() as { remaining: number }).remaining).toBe(8);
  });

  it("rejects a batch with an invalid package atomically without partial inserts", async () => {
    const account = `0.0.${Date.now()}2`;
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);
    const access = await issueAccess(account, device);

    const res = await api().app.inject({
      method: "PUT",
      url: "/v1/keypackages",
      headers: { authorization: `Bearer ${access}` },
      payload: {
        packages: [encodeBase64Url(Uint8Array.from([9, 8, 7])), "not+valid+b64url==="],
        lastResort: false,
      },
    });
    expect(res.statusCode).toBe(400);

    const countRes = await api().app.inject({
      method: "GET",
      url: "/v1/keypackages/count",
      headers: { authorization: `Bearer ${access}` },
    });
    expect((countRes.json() as { remaining: number }).remaining).toBe(0);
  });
  it("limits PUT uploads per device and leaves other devices unaffected", async () => {
    const account = `0.0.${Date.now()}3`;
    const first = generateDevice();
    const second = generateDevice();
    await insertActiveDevice(api().db, account, first);
    await insertActiveDevice(api().db, account, second);
    const a1 = await issueAccess(account, first);
    const a2 = await issueAccess(account, second);
    const put = (access: string) =>
      api().app.inject({
        method: "PUT",
        url: "/v1/keypackages",
        headers: { authorization: `Bearer ${access}` },
        payload: { packages: [encodeBase64Url(Uint8Array.from([4, 5, 6]))] },
      });

    const key = `keypackages-put:${JSON.stringify([account, first.deviceId])}`;
    for (let i = 0; i < 119; i++) rateLimiter.hit(key, 120, 60_000);
    expect((await put(a1)).statusCode).toBe(200);
    const limited = await put(a1);
    expect(limited.statusCode, limited.body).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);

    const other = await put(a2);
    expect(other.statusCode, other.body).toBe(200);
    const stored = await api()
      .db.select()
      .from(keyPackages)
      .where(eq(keyPackages.account, account));
    expect(stored).toHaveLength(2);
  });

  it("returns a retryable 409 when the last-resort lock is held, preserving stored packages", async () => {
    const account = `0.0.${Date.now()}4`;
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);
    const access = await issueAccess(account, device);
    const original = encodeBase64Url(Uint8Array.from([1, 1, 1]));
    const replacement = encodeBase64Url(Uint8Array.from([2, 2, 2]));
    const put = (blob: string) =>
      api().app.inject({
        method: "PUT",
        url: "/v1/keypackages",
        headers: { authorization: `Bearer ${access}` },
        payload: { packages: [blob], lastResort: true },
      });
    expect((await put(original)).statusCode).toBe(200);

    const lockKey = `gram:kp:${account}:${device.deviceId}`;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holder = api().sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      acquired();
      await released;
    });
    try {
      await Promise.race([ready, holder]);
      const blocked = await put(replacement);
      expect(blocked.statusCode, blocked.body).toBe(409);
      expect(blocked.json()).toMatchObject({
        error: { code: "CONFLICT", message: "key package upload is busy; retry" },
      });
      const stored = await api()
        .db.select()
        .from(keyPackages)
        .where(eq(keyPackages.account, account));
      expect(stored.map((row) => row.blob)).toEqual([original]);
    } finally {
      release();
      await holder;
    }

    expect((await put(replacement)).statusCode).toBe(200);
    const stored = await api()
      .db.select()
      .from(keyPackages)
      .where(eq(keyPackages.account, account));
    expect(stored.map((row) => row.blob)).toEqual([replacement]);
  }, 15000);
});
