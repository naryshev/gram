import { encodeBase64Url } from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { devices } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { generateDevice, insertActiveDevice, setupApi, signAuthText } from "./helpers.js";

describe("auth §10.1", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });

  it("rejects a 0x account with INVALID_ACCOUNT", async () => {
    const device = generateDevice();
    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: {
        account: "0x0000000000000000000000000000000000000001",
        devicePk: device.devicePk,
      },
    });
    expect(challenge.statusCode).toBe(400);
    expect(challenge.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });

    const token = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account: "0x0000000000000000000000000000000000000001",
        devicePk: device.devicePk,
        nonce: "n",
        sig: encodeBase64Url(new Uint8Array(64).fill(7)),
      },
    });
    expect(token.statusCode).toBe(400);
    expect(token.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });
  });

  it("issues a challenge, exchanges a token, and rejects replay", async () => {
    const account = `0.0.${Date.now()}`;
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device);

    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    expect(challenge.statusCode).toBe(200);
    const issued = challenge.json() as { nonce: string; text: string };
    expect(issued.text.startsWith("gram auth v1\nnonce:")).toBe(true);
    expect(issued.text.includes(`nonce:${issued.nonce}`)).toBe(true);

    const token = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(token.statusCode).toBe(200);
    const tokens = token.json() as { access: string; refresh: string };
    expect(tokens.access.length).toBeGreaterThan(10);
    expect(tokens.refresh.length).toBeGreaterThan(10);

    const replay = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ error: { code: "CHALLENGE_REPLAY" } });

    const refreshed = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${tokens.refresh}` },
    });
    expect(refreshed.statusCode).toBe(200);
    expect((refreshed.json() as { access: string }).access.length).toBeGreaterThan(10);
  });

  it("rejects a revoked device and a bad signature", async () => {
    const account = `0.0.${Date.now() + 1}`;
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device, "revoked");

    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const revoked = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json()).toMatchObject({ error: { code: "DEVICE_NOT_ACTIVE" } });

    const otherAccount = `0.0.${Date.now() + 2}`;
    const active = generateDevice();
    await insertActiveDevice(ctx.db, otherAccount, active);
    const challenge2 = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account: otherAccount, devicePk: active.devicePk },
    });
    const issued2 = challenge2.json() as { nonce: string; text: string };
    const badSig = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account: otherAccount,
        devicePk: active.devicePk,
        nonce: issued2.nonce,
        sig: encodeBase64Url(new Uint8Array(64).fill(7)),
      },
    });
    expect(badSig.statusCode).toBe(401);
  });

  it("rejects padded base64 signatures", async () => {
    const account = `0.0.${Date.now() + 3}`;
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device);
    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const padded = `${signAuthText(device.secretKey, issued.text)}=`;
    const response = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: { account, devicePk: device.devicePk, nonce: issued.nonce, sig: padded },
    });
    expect(response.statusCode).toBe(400);
  });

  it("rejects refresh after the device is revoked", async () => {
    const account = `0.0.${Date.now() + 4}`;
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device);
    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    const tokens = token.json() as { refresh: string };
    await ctx.db
      .update(devices)
      .set({ status: "revoked" })
      .where(eq(devices.devicePk, device.devicePk));
    const refreshed = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${tokens.refresh}` },
    });
    expect(refreshed.statusCode).toBe(401);
  });
});
