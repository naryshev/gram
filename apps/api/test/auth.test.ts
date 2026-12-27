import { encodeBase64Url } from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authChallenges, devices } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { generateDevice, insertActiveDevice, setupApi, signAuthText } from "./helpers.js";

const fixtureNonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));

describe("auth §10.1", () => {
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

  async function issueTokens(account: string, device: ReturnType<typeof generateDevice>) {
    await insertActiveDevice(api().db, account, device);
    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    return { issued, tokens: token.json() as { access: string; refresh: string }, token };
  }

  it("rejects a 0x account with INVALID_ACCOUNT", async () => {
    const device = generateDevice();
    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: {
        account: "0x0000000000000000000000000000000000000001",
        devicePk: device.devicePk,
      },
    });
    expect(challenge.statusCode).toBe(400);
    expect(challenge.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });

    const token = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account: "0x0000000000000000000000000000000000000001",
        devicePk: device.devicePk,
        nonce: fixtureNonce,
        sig: encodeBase64Url(new Uint8Array(64).fill(7)),
      },
    });
    expect(token.statusCode).toBe(400);
    expect(token.json()).toMatchObject({ error: { code: "INVALID_ACCOUNT" } });
  });

  it("issues a challenge, exchanges a token, and rejects replay", async () => {
    const account = `0.0.${Date.now()}`;
    const device = generateDevice();
    const { issued, tokens, token } = await issueTokens(account, device);
    expect(token.statusCode).toBe(200);
    expect(issued.nonce).toHaveLength(22);
    expect(issued.text.startsWith("gram auth v1\nnonce:")).toBe(true);
    expect(issued.text.includes(`nonce:${issued.nonce}`)).toBe(true);
    expect(tokens.access.length).toBeGreaterThan(10);
    expect(tokens.refresh.length).toBeGreaterThan(10);

    const replay = await api().app.inject({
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

    const refreshed = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${tokens.refresh}` },
    });
    expect(refreshed.statusCode).toBe(200);
    expect((refreshed.json() as { access: string }).access.length).toBeGreaterThan(10);
  });

  it("accepts an access token on requireAccess and rejects refresh tokens there", async () => {
    const account = `0.0.${Date.now() + 10}`;
    const device = generateDevice();
    const { tokens } = await issueTokens(account, device);

    const missing = await api().app.inject({ method: "GET", url: "/__test/session" });
    expect(missing.statusCode).toBe(401);

    const session = await api().app.inject({
      method: "GET",
      url: "/__test/session",
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ account, devicePk: device.devicePk });

    const refreshOnAccess = await api().app.inject({
      method: "GET",
      url: "/__test/session",
      headers: { authorization: `Bearer ${tokens.refresh}` },
    });
    expect(refreshOnAccess.statusCode).toBe(401);

    const accessOnRefresh = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${tokens.access}` },
    });
    expect(accessOnRefresh.statusCode).toBe(401);
  });

  it("rejects a revoked device and a bad signature", async () => {
    const account = `0.0.${Date.now() + 1}`;
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device, "revoked");

    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const revoked = await api().app.inject({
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
    await insertActiveDevice(api().db, otherAccount, active);
    const challenge2 = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account: otherAccount, devicePk: active.devicePk },
    });
    const issued2 = challenge2.json() as { nonce: string; text: string };
    const badSig = await api().app.inject({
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
    await insertActiveDevice(api().db, account, device);
    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const padded = `${signAuthText(device.secretKey, issued.text)}=`;
    const response = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: { account, devicePk: device.devicePk, nonce: issued.nonce, sig: padded },
    });
    expect(response.statusCode).toBe(400);
  });

  it("rejects refresh after the device is revoked", async () => {
    const account = `0.0.${Date.now() + 4}`;
    const device = generateDevice();
    const { tokens } = await issueTokens(account, device);
    await api()
      .db.update(devices)
      .set({ status: "revoked" })
      .where(eq(devices.devicePk, device.devicePk));
    const refreshed = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${tokens.refresh}` },
    });
    expect(refreshed.statusCode).toBe(401);
  });

  it("rejects expired, wrong-account, and wrong-devicePk challenges", async () => {
    const account = `0.0.${Date.now() + 5}`;
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);

    const expiredNonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const expiredText = `gram auth v1\nnonce:${expiredNonce}\nexp:2020-01-01T00:00:00Z`;
    await api()
      .db.insert(authChallenges)
      .values({
        nonce: expiredNonce,
        account,
        devicePk: device.devicePk,
        text: expiredText,
        expiresAt: new Date("2020-01-01T00:00:00Z"),
      });
    const expired = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: expiredNonce,
        sig: signAuthText(device.secretKey, expiredText),
      },
    });
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ error: { code: "CHALLENGE_INVALID" } });

    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };

    const wrongAccount = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account: "0.0.1",
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(wrongAccount.statusCode).toBe(401);
    expect(wrongAccount.json()).toMatchObject({ error: { code: "CHALLENGE_INVALID" } });

    const otherDevice = generateDevice();
    const challenge2 = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued2 = challenge2.json() as { nonce: string; text: string };
    const wrongPk = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: otherDevice.devicePk,
        nonce: issued2.nonce,
        sig: signAuthText(otherDevice.secretKey, issued2.text),
      },
    });
    expect(wrongPk.statusCode).toBe(401);
    expect(wrongPk.json()).toMatchObject({ error: { code: "CHALLENGE_INVALID" } });
  });
});
