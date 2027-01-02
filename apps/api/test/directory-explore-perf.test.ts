import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MirrorHttpError } from "../src/explore/mirror.js";
import { upsertWalletDirectory } from "../src/explore/service.js";
import { rateLimiter } from "../src/rate-limit.js";
import { MemoryMirrorFetcher, fixtureAccount } from "./fake-mirror.js";
import { generateAccountKey, generateDevice, setupApi, signAuthText, signWalletText } from "./helpers.js";

describe("directory batching, explore search fast-path, and profile Mirror resilience", () => {
  const mirror = new MemoryMirrorFetcher();
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi({ mirror });
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function registerRealDevice(account: string) {
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepRes.statusCode).toBe(200);
    const prep = prepRes.json() as { template: string };
    const regRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(regRes.statusCode).toBe(200);
    const ch = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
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
    return { device, access: (tok.json() as { access: string }).access };
  }

  it("batches /v1/directory and /v1/directory/batch preserving order and device-less wallets", async () => {
    rateLimiter.reset();
    const a1 = `0.0.${Date.now()}1`;
    const a2 = `0.0.${Date.now()}2`;
    const aNoDevice = `0.0.${Date.now()}3`;
    const { access: access1 } = await registerRealDevice(a1);
    await registerRealDevice(a2);

    const getRes = await api().app.inject({
      method: "GET",
      url: `/v1/directory?accounts=${a2},${aNoDevice},${a1}`,
      headers: { authorization: `Bearer ${access1}` },
    });
    expect(getRes.statusCode).toBe(200);
    const getBody = getRes.json() as {
      results: Array<{ account: string; directory: { devices: Array<{ deviceId: string }> } }>;
    };
    expect(getBody.results.map((r) => r.account)).toEqual([a2, aNoDevice, a1]);
    expect(getBody.results[0]!.directory.devices).toHaveLength(1);
    expect(getBody.results[1]!.directory.devices).toHaveLength(0);
    expect(getBody.results[2]!.directory.devices).toHaveLength(1);

    const postRes = await api().app.inject({
      method: "POST",
      url: "/v1/directory/batch",
      headers: { authorization: `Bearer ${access1}` },
      payload: { accounts: [aNoDevice, a1] },
    });
    expect(postRes.statusCode).toBe(200);
    const postBody = postRes.json() as {
      results: Array<{ account: string; directory: { devices: Array<{ deviceId: string }> } }>;
    };
    expect(postBody.results.map((r) => r.account)).toEqual([aNoDevice, a1]);
    expect(postBody.results[0]!.directory.devices).toHaveLength(0);
    expect(postBody.results[1]!.directory.devices).toHaveLength(1);
  });

  it("matches exact and prefix 0.0.x account IDs via primary-key fast path in /v1/explore/wallets", async () => {
    rateLimiter.reset();
    const base = `0.0.${Date.now()}`;
    const target1 = `${base}41`;
    const target2 = `${base}42`;
    await upsertWalletDirectory(api().db, {
      account: target1,
      handle: null,
      hbarBalanceTinybar: "42000",
      nftTokenIds: [],
      isContract: false,
      lastActiveAt: new Date("2027-01-01T00:00:02.000Z"),
    });
    await upsertWalletDirectory(api().db, {
      account: target2,
      handle: null,
      hbarBalanceTinybar: "42000",
      nftTokenIds: [],
      isContract: false,
      lastActiveAt: new Date("2027-01-01T00:00:01.000Z"),
    });

    const exactRes = await api().app.inject({ method: "GET", url: `/v1/explore/wallets?q=${target1}` });
    expect(exactRes.statusCode).toBe(200);
    expect((exactRes.json() as { items: Array<{ account: string }> }).items.map((i) => i.account)).toEqual([target1]);

    const prefixRes = await api().app.inject({ method: "GET", url: `/v1/explore/wallets?q=${base}4` });
    expect(prefixRes.statusCode).toBe(200);
    expect((prefixRes.json() as { items: Array<{ account: string }> }).items.map((i) => i.account)).toEqual([target1, target2]);
  });

  it("serves stale cached profile instead of 502 when Mirror Node fails during refresh", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}5`;
    await upsertWalletDirectory(api().db, {
      account,
      handle: "stale.hbar",
      hbarBalanceTinybar: "999",
      nftTokenIds: ["0.0.77"],
      isContract: false,
      lastActiveAt: new Date("2026-12-01T00:00:00.000Z"),
      indexedAt: new Date("2020-01-01T00:00:00.000Z"),
    });

    const origGetAccount = mirror.getAccount.bind(mirror);
    mirror.getAccount = async () => {
      throw new MirrorHttpError(503, "mirror unavailable");
    };
    try {
      const res = await api().app.inject({
        method: "GET",
        url: `/v1/explore/wallets/${account}`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { wallet: { account: string; handle: string | null } };
      expect(body.wallet.account).toBe(account);
      expect(body.wallet.handle).toBe("stale.hbar");
    } finally {
      mirror.getAccount = origGetAccount;
    }

    const cold = `0.0.${Date.now()}6`;
    mirror.seed(fixtureAccount(cold, { balanceTinybar: "12345" }), [{ tokenId: "0.0.88" }]);
    const coldRes = await api().app.inject({
      method: "GET",
      url: `/v1/explore/wallets/${cold}`,
    });
    expect(coldRes.statusCode).toBe(200);
    expect((coldRes.json() as { wallet: { nftTokenIds: string[] } }).wallet.nftTokenIds).toEqual(["0.0.88"]);
  });

  it("CB-02: keys authenticated /v1/directory reads per-account and sets Cache-Control + Vary", async () => {
    rateLimiter.reset();
    const a1 = `0.0.${Date.now()}7`;
    const a2 = `0.0.${Date.now()}8`;
    const { access: access1 } = await registerRealDevice(a1);
    const { access: access2 } = await registerRealDevice(a2);

    // Unauthenticated reads must fetch the current directory
    const anonRes = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${a1}`,
      remoteAddress: "10.20.1.1",
    });
    expect(anonRes.statusCode).toBe(200);
    expect(anonRes.headers["cache-control"]).toBe("private, no-store");
    expect(anonRes.headers["vary"]).toContain("Authorization");

    // Authenticated reads are not cached and use a per-account bucket > 120/min
    for (let i = 0; i < 130; i++) {
      const r = await api().app.inject({
        method: "GET",
        url: `/v1/directory?accounts=${a1},${a2}`,
        headers: { authorization: `Bearer ${access1}` },
        remoteAddress: "10.20.1.2",
      });
      expect(r.statusCode).toBe(200);
      if (i === 0) {
        expect(r.headers["cache-control"]).toBe("private, no-store");
        expect(r.headers["vary"]).toContain("Authorization");
      }
    }

    // Second account on the same IP is isolated in its own per-account bucket
    const otherRes = await api().app.inject({
      method: "GET",
      url: `/v1/directory?accounts=${a1}`,
      headers: { authorization: `Bearer ${access2}` },
      remoteAddress: "10.20.1.2",
    });
    expect(otherRes.statusCode).toBe(200);
  });
  it("returns current devices on every directory read without allowing HTTP caching", async () => {
    rateLimiter.reset();
    const account = `0.0.${Date.now()}91`;
    const urls = [
      "/v1/directory/" + account,
      "/v1/directory?accounts=" + account,
    ];
    const readDirectory = async () => {
      const results: Array<Array<{ deviceId: string; status: string }>> = [];
      for (const url of urls) {
        const res = await api().app.inject({ method: "GET", url, remoteAddress: "10.20.9.2" });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.headers["cache-control"]).toBe("private, no-store");
        expect(res.headers["vary"]).toContain("Authorization");
        const body = res.json();
        results.push((body.results ? body.results[0].directory : body).devices);
      }
      const batch = await api().app.inject({
        method: "POST",
        url: "/v1/directory/batch",
        remoteAddress: "10.20.9.2",
        payload: { accounts: [account] },
      });
      expect(batch.statusCode, batch.body).toBe(200);
      expect(batch.headers["cache-control"]).toBe("private, no-store");
      results.push(batch.json().results[0].directory.devices);
      return results;
    };

    for (const devices of await readDirectory()) expect(devices).toEqual([]);
    const { device, access } = await registerRealDevice(account);
    for (const devices of await readDirectory()) {
      expect(devices).toEqual([expect.objectContaining({ deviceId: device.deviceId, status: "active" })]);
    }
    for (const url of urls) {
      const owner = await api().app.inject({
        method: "GET",
        url,
        headers: { authorization: "Bearer " + access },
        remoteAddress: "10.20.9.2",
      });
      expect(owner.statusCode, owner.body).toBe(200);
      expect(owner.headers["cache-control"]).toBe("private, no-store");
    }

    for (const url of ["/v1/directory/invalid", "/v1/directory?accounts=invalid", "/v1/directory"]) {
      const res = await api().app.inject({ method: "GET", url, remoteAddress: "10.20.9.2" });
      expect(res.statusCode, res.body).toBe(400);
      expect(res.headers["cache-control"]).toBe("private, no-store");
    }
    rateLimiter.reset();
    for (let i = 0; i < 120; i++) rateLimiter.hit("directory-read:10.20.9.2", 120, 60_000);
    const limited = await api().app.inject({ method: "GET", url: urls[0]!, remoteAddress: "10.20.9.2" });
    expect(limited.statusCode, limited.body).toBe(429);
    expect(limited.headers["cache-control"]).toBe("private, no-store");
    rateLimiter.reset();
  });
});