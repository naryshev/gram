import { encodeBase64Url } from "@gram/protocol";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyPackages } from "../src/db/schema.js";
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
});
