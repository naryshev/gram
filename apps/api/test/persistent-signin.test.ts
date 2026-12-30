import { encodeBase64Url } from "@gram/protocol";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEVICE_AUTH_IDLE_MAX_MS,
  WALLET_AUTH_MAX_AGE_MS,
} from "../src/auth/service.js";
import { authChallenges, devices } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  generateAccountKey,
  generateDevice,
  insertActiveDevice,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

describe("persistent sign-in via device key", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;
  let seq = 900_000;
  const nextAccount = () => `0.0.${++seq}`;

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

  async function requestChallenge(
    account: string,
    devicePk: string,
    headers?: Record<string, string>,
  ) {
    return api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      headers,
      payload: { account, devicePk },
    });
  }

  async function exchange(
    account: string,
    devicePk: string,
    nonce: string,
    sig: string,
    headers?: Record<string, string>,
  ) {
    return api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      headers,
      payload: { account, devicePk, nonce, sig },
    });
  }

  it("issues domain-separated challenges bound to network, account, deviceId, and origin, enforces single-use & expiry", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);

    const ch = await requestChallenge(account, device.devicePk, {
      origin: "https://app.usegram.app",
    });
    expect(ch.statusCode).toBe(200);
    const issued = ch.json() as { nonce: string; text: string };
    expect(issued.text).toContain("gram auth v1\n");
    expect(issued.text).toContain(`nonce:${issued.nonce}`);
    expect(issued.text).toContain("network:mainnet");
    expect(issued.text).toContain(`account:${account}`);
    expect(issued.text).toContain(`device:${device.deviceId}`);
    expect(issued.text).toContain("origin:https://app.usegram.app");

    // First exchange succeeds
    const sig = signAuthText(device.secretKey, issued.text);
    const ok = await exchange(account, device.devicePk, issued.nonce, sig);
    expect(ok.statusCode).toBe(200);
    const tokens = ok.json() as { access: string; refresh: string };
    expect(tokens.access.length).toBeGreaterThan(20);
    expect(tokens.refresh.length).toBeGreaterThan(20);

    // Replay is rejected
    const replay = await exchange(account, device.devicePk, issued.nonce, sig);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ error: { code: "CHALLENGE_REPLAY" } });

    // Expired challenge is rejected
    const expiredNonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const expiredText = `gram auth v1\nnonce:${expiredNonce}\nexp:2020-01-01T00:00:00Z\nnetwork:mainnet\naccount:${account}\ndevice:${device.deviceId}`;
    await api()
      .db.insert(authChallenges)
      .values({
        nonce: expiredNonce,
        account,
        devicePk: device.devicePk,
        text: expiredText,
        expiresAt: new Date("2020-01-01T00:00:00Z"),
      });
    const expRes = await exchange(
      account,
      device.devicePk,
      expiredNonce,
      signAuthText(device.secretKey, expiredText),
    );
    expect(expRes.statusCode).toBe(401);
    expect(expRes.json()).toMatchObject({ error: { code: "CHALLENGE_INVALID" } });
  });

  it("returns identical 401 errors for an unknown device and a wrong signature (anti-enumeration)", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const activeDevice = generateDevice();
    const wrongSigner = generateDevice();
    const unknownDevice = generateDevice();
    await insertActiveDevice(api().db, account, activeDevice);

    // 1. Known device with signature from wrong device key
    const ch1 = await requestChallenge(account, activeDevice.devicePk);
    expect(ch1.statusCode).toBe(200);
    const issued1 = ch1.json() as { nonce: string; text: string };
    const wrongSigRes = await exchange(
      account,
      activeDevice.devicePk,
      issued1.nonce,
      signAuthText(wrongSigner.secretKey, issued1.text),
    );

    // 2. Unknown device (even with a valid self-signature)
    const ch2 = await requestChallenge(account, unknownDevice.devicePk);
    expect(ch2.statusCode).toBe(200);
    const issued2 = ch2.json() as { nonce: string; text: string };
    const unknownDevRes = await exchange(
      account,
      unknownDevice.devicePk,
      issued2.nonce,
      signAuthText(unknownDevice.secretKey, issued2.text),
    );

    expect(wrongSigRes.statusCode).toBe(401);
    expect(unknownDevRes.statusCode).toBe(401);
    expect(unknownDevRes.json()).toEqual(wrongSigRes.json());
    expect(wrongSigRes.json()).toEqual({
      error: { code: "UNAUTHORIZED", message: "authentication failed" },
    });
  });

  it("rejects revoked devices immediately on /v1/auth/token and /v1/auth/refresh", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);

    const ch1 = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const initial = await exchange(
      account,
      device.devicePk,
      ch1.nonce,
      signAuthText(device.secretKey, ch1.text),
    );
    expect(initial.statusCode).toBe(200);
    const { refresh } = initial.json() as { access: string; refresh: string };

    // Revoke device
    await api()
      .db.update(devices)
      .set({ status: "revoked", revokedAt: new Date() })
      .where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId)));

    // Refresh fails immediately
    const refreshRes = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${refresh}` },
    });
    expect(refreshRes.statusCode).toBe(401);

    // Fresh device-key challenge/token fails immediately
    const ch2 = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const tokenRes = await exchange(
      account,
      device.devicePk,
      ch2.nonce,
      signAuthText(device.secretKey, ch2.text),
    );
    expect(tokenRes.statusCode).toBe(401);
    expect(tokenRes.json()).toMatchObject({ error: { code: "DEVICE_NOT_ACTIVE" } });
  });

  it("enforces the 30-day absolute walletAuthAt cap and 14-day idle lastAuthAt cap, and recovers via wallet re-auth", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();

    // Register via real wallet signature
    const prep1 = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prep1.statusCode).toBe(200);
    const prep1Body = prep1.json() as { template: string; inboxTopic: string };
    const reg1 = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep1Body.template,
        sig: signWalletText(wallet.secretKey, prep1Body.template),
        keyType: "ed25519",
      },
    });
    expect(reg1.statusCode).toBe(200);

    // Issue initial tokens while within window
    const ch0 = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const tok0 = await exchange(
      account,
      device.devicePk,
      ch0.nonce,
      signAuthText(device.secretKey, ch0.text),
    );
    expect(tok0.statusCode).toBe(200);
    const { refresh } = tok0.json() as { access: string; refresh: string };

    // 1. Exceed 14-day idle cap
    const idleExpired = new Date(Date.now() - DEVICE_AUTH_IDLE_MAX_MS - 60_000);
    await api()
      .db.update(devices)
      .set({ lastAuthAt: idleExpired })
      .where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId)));

    const chIdle = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const idleRes = await exchange(
      account,
      device.devicePk,
      chIdle.nonce,
      signAuthText(device.secretKey, chIdle.text),
    );
    expect(idleRes.statusCode).toBe(401);
    expect(idleRes.json()).toMatchObject({ error: { code: "WALLET_REAUTH_REQUIRED" } });

    // 2. Exceed 30-day absolute walletAuthAt cap (even with fresh lastAuthAt)
    const walletExpired = new Date(Date.now() - WALLET_AUTH_MAX_AGE_MS - 60_000);
    await api()
      .db.update(devices)
      .set({ walletAuthAt: walletExpired, lastAuthAt: new Date() })
      .where(and(eq(devices.account, account), eq(devices.deviceId, device.deviceId)));

    const chAbs = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const absRes = await exchange(
      account,
      device.devicePk,
      chAbs.nonce,
      signAuthText(device.secretKey, chAbs.text),
    );
    expect(absRes.statusCode).toBe(401);
    expect(absRes.json()).toMatchObject({ error: { code: "WALLET_REAUTH_REQUIRED" } });

    const refreshAbs = await api().app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      headers: { authorization: `Bearer ${refresh}` },
    });
    expect(refreshAbs.statusCode).toBe(401);
    expect(refreshAbs.json()).toMatchObject({ error: { code: "WALLET_REAUTH_REQUIRED" } });

    // 3. Re-authenticate the SAME active device with a fresh wallet signature (after waiting 1s so issuedAt advances)
    await new Promise((r) => setTimeout(r, 1100));
    const prep2 = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prep2.statusCode).toBe(200);
    const prep2Body = prep2.json() as { template: string; inboxTopic: string };
    expect(prep2Body.inboxTopic).toBe(prep1Body.inboxTopic);

    const reg2 = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep2Body.template,
        sig: signWalletText(wallet.secretKey, prep2Body.template),
        keyType: "ed25519",
      },
    });
    expect(reg2.statusCode).toBe(200);

    // Device-key auth works again immediately
    const chOk = (await requestChallenge(account, device.devicePk)).json() as {
      nonce: string;
      text: string;
    };
    const okAgain = await exchange(
      account,
      device.devicePk,
      chOk.nonce,
      signAuthText(device.secretKey, chOk.text),
    );
    expect(okAgain.statusCode).toBe(200);
  });

  it("rate-limits /v1/auth/challenge per IP and per account", async () => {
    rateLimiter.reset();
    const account = nextAccount();
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);

    // 20 requests succeed
    for (let i = 0; i < 20; i += 1) {
      const res = await requestChallenge(account, device.devicePk);
      expect(res.statusCode).toBe(200);
    }
    // 21st request hits rate limit
    const limited = await requestChallenge(account, device.devicePk);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });
});
