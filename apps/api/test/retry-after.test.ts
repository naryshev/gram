import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rateLimiter, RateLimiter } from "../src/rate-limit.js";
import { HttpError, retryAfterSeconds } from "../src/errors.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

type Device = { account: string; deviceId: string; token: string };
type Method = "GET" | "POST" | "PATCH";

const origin = "https://app.usegram.app";
const sha256 = Buffer.alloc(32, 4).toString("base64url");

describe("Retry-After on 429 responses", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let devices: Device[];
  let other: Device;

  async function addDevice(account: string): Promise<Device> {
    const material = generateDevice();
    const tokens = await issueAccess(ctx, account, material);
    return { account, deviceId: material.deviceId, token: tokens.access };
  }

  function send(device: Device | null, method: Method, url: string, payload?: Record<string, unknown>, requestOrigin = origin) {
    return ctx.app.inject({
      method,
      url,
      headers: {
        origin: requestOrigin,
        ...(device ? { authorization: "Bearer " + device.token } : {}),
      },
      ...(payload ? { payload } : {}),
    });
  }

  function fill(key: string, limit: number, windowMs = 60_000, now = Date.now()) {
    for (let i = 0; i < limit; i++) rateLimiter.hit(key, limit, windowMs, now);
  }

  function expectLimited(res: Awaited<ReturnType<typeof send>>, expected?: number | string) {
    expect(res.statusCode, res.body).toBe(429);
    if (expected !== undefined && typeof expected === "string") {
      expect(res.json().error.message).toBe(expected);
    }
    const header = res.headers["retry-after"];
    expect(String(header ?? "")).toMatch(/^[1-9][0-9]*$/);
    if (typeof expected === "number") expect(Number(header)).toBe(expected);
    return Number(header);
  }

  function freeze() {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    return { now, spy };
  }

  function deviceKey(kind: "read" | "write", d: Device) {
    return "chat-state-" + kind + "-device:" + JSON.stringify([d.account, d.deviceId]);
  }

  beforeAll(async () => {
    ctx = await setupApi();
    devices = [];
    for (let i = 0; i < 4; i++) devices.push(await addDevice("0.0.9101"));
    other = await addDevice("0.0.9102");
  });

  beforeEach(async () => {
    rateLimiter.reset();
    await ctx.sql`DELETE FROM pending_dms`;
    await ctx.sql`DELETE FROM pending_dm_daily_usage`;
    await ctx.sql`DELETE FROM blob_usage`;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (ctx) {
      await ctx.app.close();
      await ctx.sql.end({ timeout: 5 });
    }
  });

  const cases: Array<{
    name: string;
    method: Method;
    url: string;
    key: (d: Device) => string;
    limit: number;
    payload?: Record<string, unknown>;
    anonymous?: boolean;
  }> = [
    { name: "auth", method: "POST", url: "/v1/auth/refresh", key: () => "auth-refresh:127.0.0.1", limit: 30, payload: { refresh: "invalid" }, anonymous: true },
    { name: "websocket ticket", method: "POST", url: "/v1/ws/ticket", key: (d) => "ws-ticket:" + d.account, limit: 30 },
    { name: "receipt", method: "GET", url: "/v1/conversations/missing/receipts", key: (d) => "receipt-get:" + d.account, limit: 120 },
    { name: "read receipt settings", method: "GET", url: "/v1/me/settings/read-receipts", key: (d) => "read-receipts-settings:" + d.account, limit: 60 },
    { name: "typing indicator settings", method: "GET", url: "/v1/me/settings/typing-indicators", key: (d) => "typing-indicators-settings:" + d.account, limit: 60 },
    { name: "invite creation", method: "POST", url: "/v1/servers/missing/invites", key: (d) => "invite-create:" + d.account, limit: 20, payload: {} },
    { name: "invite redemption", method: "POST", url: "/v1/invites/missing/redeem", key: (d) => "invite-join:" + d.account, limit: 20 },
    { name: "public invite lookup", method: "GET", url: "/v1/invites/missing", key: () => "invite-get:127.0.0.1", limit: 30, anonymous: true },
    { name: "chat-state device read", method: "GET", url: "/v1/me/chat-state", key: (d) => deviceKey("read", d), limit: 120 },
    { name: "chat-state account read", method: "GET", url: "/v1/me/chat-state", key: (d) => "chat-state-read:" + d.account, limit: 360 },
    { name: "chat-state device write", method: "PATCH", url: "/v1/me/chat-state/threads/group:abc", key: (d) => deviceKey("write", d), limit: 240, payload: { hidden: true } },
    { name: "chat-state account write", method: "PATCH", url: "/v1/me/chat-state/threads/group:abc", key: (d) => "chat-state-write:" + d.account, limit: 480, payload: { hidden: true } },
    { name: "client settings write", method: "PATCH", url: "/v1/me/settings", key: (d) => deviceKey("write", d), limit: 240, payload: { enterToSend: true } },
  ];

  it.each(cases)("returns the remaining window for the $name limiter", async (c) => {
    const d = devices[0]!;
    const { now, spy } = freeze();
    fill(c.key(d), c.limit, 60_000, now);
    spy.mockReturnValue(now + 18_200);
    const res = await send(c.anonymous ? null : d, c.method, c.url, c.payload);
    expectLimited(res, 42);

    spy.mockReturnValue(now + 59_999);
    expectLimited(await send(c.anonymous ? null : d, c.method, c.url, c.payload), 1);
  });

  it("enforces an actual request sequence and resets after the window", async () => {
    const d = devices[0]!;
    const { now, spy } = freeze();
    for (let i = 0; i < 120; i++) {
      const res = await send(d, "GET", "/v1/me/chat-state");
      expect(res.statusCode).toBe(200);
      expect(res.headers["retry-after"]).toBeUndefined();
    }
    expectLimited(await send(d, "GET", "/v1/me/chat-state"), 60);

    // Another device of the same account still has its own allowance.
    expect((await send(devices[1]!, "GET", "/v1/me/chat-state")).statusCode).toBe(200);

    spy.mockReturnValue(now + 60_000);
    expect((await send(d, "GET", "/v1/me/chat-state")).statusCode).toBe(200);
  });

  it("enforces the shared account ceiling without affecting other accounts", async () => {
    const { now } = freeze();
    for (const d of devices.slice(0, 3)) {
      fill(deviceKey("read", d), 120, 60_000, now);
    }
    fill("chat-state-read:" + devices[0]!.account, 360, 60_000, now);
    expectLimited(await send(devices[3]!, "GET", "/v1/me/chat-state"), 60);
    expect((await send(other, "GET", "/v1/me/chat-state")).statusCode).toBe(200);
  });

  it("does not consume account allowance with requests from a blocked device", async () => {
    const d = devices[0]!;
    const { now } = freeze();
    fill(deviceKey("write", d), 240, 60_000, now);
    fill("chat-state-write:" + d.account, 479, 60_000, now);
    expectLimited(await send(d, "PATCH", "/v1/me/settings", { enterToSend: true }), 60);
    expect((await send(devices[1]!, "PATCH", "/v1/me/settings", { enterToSend: true })).statusCode).toBe(200);
    expectLimited(await send(devices[1]!, "PATCH", "/v1/me/settings", { enterToSend: false }), 60);
  });

  it("returns Retry-After until UTC midnight for blob quotas", async () => {
    const d = devices[0]!;
    const original = ctx.config.blobDailyQuotaBytes;
    const start = new Date();
    start.setUTCHours(23, 58, 30, 500);
    vi.spyOn(Date, "now").mockReturnValue(start.getTime());
    try {
      ctx.config.blobDailyQuotaBytes = 1;
      const tooLarge = await send(d, "POST", "/v1/blobs", { size: 1024, sha256, purpose: "body" });
      expectLimited(tooLarge, 90);

      ctx.config.blobDailyQuotaBytes = 1500;
      await ctx.sql`INSERT INTO blob_usage (account, day, bytes) VALUES (${d.account}, ${start.toISOString().slice(0, 10)}::date, 1500)`;
      const exhausted = await send(d, "POST", "/v1/blobs/presign-upload", { size: 1024, sha256, purpose: "body" });
      expectLimited(exhausted, 90);
    } finally {
      ctx.config.blobDailyQuotaBytes = original;
    }
  });

  it("returns Retry-After for pending DM daily and capacity limits", async () => {
    const d = devices[0]!;
    const start = new Date();

    await ctx.sql`INSERT INTO pending_dm_daily_usage (sender_account, day, count) VALUES (${d.account}, ${start.toISOString().slice(0, 10)}, 200)`;
    expectLimited(
      await send(d, "POST", "/v1/pending-dms", { recipient: other.account, count: 1 }),
      "daily pending DM message limit exceeded",
    );
    const daily = await send(d, "POST", "/v1/pending-dms", { recipient: other.account, count: 1 });
    const dailySeconds = expectLimited(daily, "daily pending DM message limit exceeded");
    expect(dailySeconds).toBeLessThanOrEqual(86400);
    const expectedDaily = retryAfterSeconds(Date.parse(start.toISOString().slice(0, 10) + "T00:00:00.000Z") + 86400_000);
    expect(Math.abs(dailySeconds - expectedDaily)).toBeLessThanOrEqual(5);

    await ctx.sql`DELETE FROM pending_dm_daily_usage`;
    await ctx.sql`
      INSERT INTO pending_dms (id, sender_account, recipient_account, message_count, expires_at)
      SELECT 'sender-' || n, ${d.account}, '0.0.' || (20000 + n), 1, ${new Date(start.getTime() + 86_400_000).toISOString()}::timestamptz
      FROM generate_series(1, 50) AS n
    `;
    const sender = await send(d, "POST", "/v1/pending-dms", { recipient: other.account, count: 1 });
    expectLimited(sender, "too many open pending DM recipients");
    expect(expectLimited(sender)).toBeGreaterThanOrEqual(59);
    expect(expectLimited(sender)).toBeLessThanOrEqual(60);

    await ctx.sql`DELETE FROM pending_dms`;
    await ctx.sql`
      INSERT INTO pending_dms (id, sender_account, recipient_account, message_count, expires_at)
      SELECT 'recipient-' || n, '0.0.' || (30000 + n), ${other.account}, 1, ${new Date(start.getTime() + 86_400_000).toISOString()}::timestamptz
      FROM generate_series(1, 100) AS n
    `;
    await ctx.sql`
      INSERT INTO friend_requests (id, from_account, to_account, status)
      SELECT 'retry-friend-' || n, '0.0.' || (30000 + n), ${other.account}, 'accepted'
      FROM generate_series(1, 100) AS n
    `;
    try {
      const recipient = await send(d, "POST", "/v1/pending-dms", { recipient: other.account, count: 1 });
      expectLimited(recipient, "recipient pending DM inbox is full");
      expect(expectLimited(recipient)).toBeGreaterThanOrEqual(59);
    expect(expectLimited(recipient)).toBeLessThanOrEqual(60);
    } finally {
      await ctx.sql`DELETE FROM friend_requests WHERE id LIKE 'retry-friend-%'`;
    }
  });

  it("exposes Retry-After and the existing ETag header to the app origin", async () => {
    const d = devices[0]!;
    fill(deviceKey("read", d), 120);
    const limited = await send(d, "GET", "/v1/me/chat-state");
    expectLimited(limited);
    expect(limited.headers["access-control-allow-origin"]).toBe(origin);
    const exposed = String(limited.headers["access-control-expose-headers"] ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase());
    expect(exposed).toEqual(expect.arrayContaining(["etag", "retry-after"]));

    const ok = await send(other, "GET", "/v1/me/chat-state");
    expect(ok.statusCode).toBe(200);
    expect(String(ok.headers["access-control-expose-headers"]).toLowerCase()).toContain("retry-after");

    const disallowed = await send(d, "GET", "/v1/me/chat-state", undefined, "https://evil.example");
    expect(disallowed.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows a normal burst from four devices of one account", async () => {
    freeze();
    const statuses: number[] = [];
    const read = async (d: Device) => {
      statuses.push((await send(d, "GET", "/v1/me/chat-state")).statusCode);
    };

    for (const d of devices) {
      // Initial sync, reconnect, focus, and a periodic poll.
      for (let i = 0; i < 4; i++) await read(d);
    }
    for (let change = 0; change < 10; change++) {
      for (const d of devices) {
        const write = await send(d, "PATCH", "/v1/me/chat-state/threads/group:abc", { hidden: change % 2 === 0 });
        statuses.push(write.statusCode);
        // Each write notifies every device, which then re-reads the snapshot.
        for (const reader of devices) await read(reader);
      }
    }
    expect(statuses).toHaveLength(4 * 4 + 40 * 5);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it("rounds retry time up and never returns less than one second", () => {
    expect(retryAfterSeconds(10_000, 10_000)).toBe(1);
    expect(retryAfterSeconds(10_001, 10_000)).toBe(1);
    expect(retryAfterSeconds(11_001, 10_000)).toBe(2);

    const limiter = new RateLimiter();
    limiter.hit("hourly", 1, 3_600_000, 0);
    try {
      limiter.hit("hourly", 1, 3_600_000, 1000);
      expect.unreachable("expected rate limit");
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError);
      expect((error as HttpError).retryAt).toBe(3_600_000);
    }
  });
});
