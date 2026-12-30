import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PENDING_DM_COUNT_MAX,
  PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY,
  PENDING_DM_MAX_RECIPIENTS_PER_SENDER,
  PENDING_DM_MAX_SENDERS_PER_RECIPIENT,
  PENDING_DM_TOTAL_COUNT_CAP,
  PendingDmsListResponseSchema,
  PendingDmUpsertResponseSchema,
} from "@gram/api-client";
import { cleanupEphemeralTables } from "../src/db/cleanup.js";
import { pendingDmDailyUsage, pendingDms } from "../src/db/schema.js";
import { sweepExpiredPendingDms, upsertPendingDm } from "../src/pending-dms/service.js";
import { rateLimiter } from "../src/rate-limit.js";
import { PENDING_DM_IP_WRITE_LIMIT } from "../src/routes/pending-dms.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

type Ctx = Awaited<ReturnType<typeof setupApi>>;

interface Session {
  account: string;
  access: string;
  device: ReturnType<typeof generateDevice>;
}

let counter = 0;
function nextAccount(): string {
  counter += 1;
  return `0.0.${Date.now()}${String(counter).padStart(4, "0")}`;
}

describe("Pending DMs API", () => {
  let ctx: Ctx | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  beforeEach(() => {
    rateLimiter.reset();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api(): Ctx {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function session(): Promise<Session> {
    rateLimiter.reset();
    const account = nextAccount();
    const device = generateDevice();
    const tokens = await issueAccess(api(), account, device);
    return { account, access: tokens.access, device };
  }

  function call(
    who: Session | null,
    method: "GET" | "POST" | "PUT",
    url: string,
    payload?: unknown,
  ) {
    return api().app.inject({
      method,
      url,
      headers: who ? { authorization: `Bearer ${who.access}` } : {},
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  it("requires auth on all pending-dms endpoints", async () => {
    const r1 = await call(null, "POST", "/v1/pending-dms", { recipient: "0.0.12345", count: 1 });
    const r2 = await call(null, "GET", "/v1/pending-dms");
    const r3 = await call(null, "POST", "/v1/pending-dms/someid/flushed");
    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    expect(r3.statusCode).toBe(401);
  });

  it("rejects self-targeting and non-native account IDs", async () => {
    const alice = await session();
    const selfRes = await call(alice, "POST", "/v1/pending-dms", {
      recipient: alice.account,
      count: 1,
    });
    expect(selfRes.statusCode).toBe(400);

    const evmRes = await call(alice, "POST", "/v1/pending-dms", {
      recipient: "0x1234567890abcdef1234567890abcdef12345678",
      count: 1,
    });
    expect(evmRes.statusCode).toBe(400);

    const badRes = await call(alice, "POST", "/v1/pending-dms", {
      recipient: "not-an-account",
      count: 1,
    });
    expect(badRes.statusCode).toBe(400);
  });

  it("upserts, clamps per-call count to 50, caps total count, and tracks recipientReady", async () => {
    const alice = await session();
    const bobAccount = nextAccount();

    // Passing count=999 must be clamped to 50.
    const r1 = await call(alice, "POST", "/v1/pending-dms", {
      recipient: bobAccount,
      count: 999,
    });
    expect(r1.statusCode).toBe(200);
    const parsed1 = PendingDmUpsertResponseSchema.parse(r1.json());
    expect(parsed1.pending.recipient).toBe(bobAccount);
    expect(parsed1.pending.count).toBe(PENDING_DM_COUNT_MAX);
    expect(parsed1.pending.recipientReady).toBe(false);

    // Incrementing again updates count and refreshes expiry.
    const r2 = await call(alice, "POST", "/v1/pending-dms", {
      recipient: bobAccount,
      count: 3,
    });
    expect(r2.statusCode).toBe(200);
    const parsed2 = PendingDmUpsertResponseSchema.parse(r2.json());
    expect(parsed2.pending.id).toBe(parsed1.pending.id);
    expect(parsed2.pending.count).toBe(PENDING_DM_COUNT_MAX + 3);

    // Total count cap: push across multiple days in DB to verify total cap of 500.
    await api().db
      .update(pendingDms)
      .set({ messageCount: PENDING_DM_TOTAL_COUNT_CAP - 5 })
      .where(eq(pendingDms.id, parsed1.pending.id));
    const r3 = await call(alice, "POST", "/v1/pending-dms", {
      recipient: bobAccount,
      count: 20,
    });
    expect(r3.statusCode).toBe(200);
    expect(PendingDmUpsertResponseSchema.parse(r3.json()).pending.count).toBe(
      PENDING_DM_TOTAL_COUNT_CAP,
    );

    // Now Bob joins Gram and uploads a KeyPackage -> recipientReady flips to true!
    const bobDevice = generateDevice();
    const bobTokens = await issueAccess(api(), bobAccount, bobDevice);
    const bob: Session = { account: bobAccount, access: bobTokens.access, device: bobDevice };

    // Active device without KeyPackage is still not ready.
    const listBeforeKp = PendingDmsListResponseSchema.parse(
      (await call(alice, "GET", "/v1/pending-dms")).json(),
    );
    expect(listBeforeKp.outgoing[0]?.recipientReady).toBe(false);

    const kpRes = await call(bob, "PUT", "/v1/keypackages", {
      packages: ["AQIDBAUGBwgJCgsMDQ4PEA"],
      lastResort: true,
    });
    expect(kpRes.statusCode).toBe(200);

    const listAfterKp = PendingDmsListResponseSchema.parse(
      (await call(alice, "GET", "/v1/pending-dms")).json(),
    );
    expect(listAfterKp.outgoing[0]?.recipientReady).toBe(true);
  });

  it("exposes incoming metadata ONLY to the authenticated recipient and returns identical 404 for foreign/unknown flush", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();

    const upRes = await call(alice, "POST", "/v1/pending-dms", {
      recipient: bob.account,
      count: 4,
    });
    expect(upRes.statusCode).toBe(200);
    const pendingId = PendingDmUpsertResponseSchema.parse(upRes.json()).pending.id;

    // Bob sees incoming metadata from Alice (and no id or message content).
    const bobList = PendingDmsListResponseSchema.parse(
      (await call(bob, "GET", "/v1/pending-dms")).json(),
    );
    expect(bobList.incoming).toHaveLength(1);
    expect(bobList.incoming[0]).toMatchObject({
      sender: alice.account,
      count: 4,
    });
    expect(Object.keys(bobList.incoming[0]!).sort()).toEqual(["count", "firstAt", "sender"]);

    // Carol sees nothing.
    const carolList = PendingDmsListResponseSchema.parse(
      (await call(carol, "GET", "/v1/pending-dms")).json(),
    );
    expect(carolList.incoming).toHaveLength(0);
    expect(carolList.outgoing).toHaveLength(0);

    // Foreign flush (Bob or Carol) vs unknown id must return identical 404 status and body.
    const foreignBob = await call(bob, "POST", `/v1/pending-dms/${pendingId}/flushed`);
    const foreignCarol = await call(carol, "POST", `/v1/pending-dms/${pendingId}/flushed`);
    const unknownAlice = await call(alice, "POST", "/v1/pending-dms/nonexistent_id_123/flushed");
    expect(foreignBob.statusCode).toBe(404);
    expect(foreignCarol.statusCode).toBe(404);
    expect(unknownAlice.statusCode).toBe(404);
    expect(foreignBob.json()).toEqual(unknownAlice.json());
    expect(foreignCarol.json()).toEqual(unknownAlice.json());

    // Sender (Alice) can flush.
    const flushRes = await call(alice, "POST", `/v1/pending-dms/${pendingId}/flushed`);
    expect(flushRes.statusCode).toBe(200);
    expect(flushRes.json()).toEqual({ flushed: true, id: pendingId });

    // Second flush returns identical 404.
    const flushAgain = await call(alice, "POST", `/v1/pending-dms/${pendingId}/flushed`);
    expect(flushAgain.statusCode).toBe(404);
    expect(flushAgain.json()).toEqual(unknownAlice.json());

    // Both outgoing and incoming are now empty.
    const aliceAfter = PendingDmsListResponseSchema.parse(
      (await call(alice, "GET", "/v1/pending-dms")).json(),
    );
    const bobAfter = PendingDmsListResponseSchema.parse(
      (await call(bob, "GET", "/v1/pending-dms")).json(),
    );
    expect(aliceAfter.outgoing).toHaveLength(0);
    expect(bobAfter.incoming).toHaveLength(0);
  });

  it("enforces per-sender daily message cap, per-sender open recipient cap, and per-recipient sender cap", async () => {
    // 1. Daily message cap (200/day)
    const sender1 = await session();
    const target1 = nextAccount();
    for (let i = 0; i < 4; i++) {
      const res = await call(sender1, "POST", "/v1/pending-dms", {
        recipient: target1,
        count: PENDING_DM_COUNT_MAX, // 50 * 4 = 200
      });
      expect(res.statusCode).toBe(200);
    }
    const overDaily = await call(sender1, "POST", "/v1/pending-dms", {
      recipient: target1,
      count: 1,
    });
    expect(overDaily.statusCode).toBe(429);

    // 2. Per-sender open recipient cap (50 recipients)
    const sender2 = await session();
    for (let i = 0; i < PENDING_DM_MAX_RECIPIENTS_PER_SENDER; i++) {
      rateLimiter.reset();
      await upsertPendingDm(api().db, sender2.account, nextAccount(), 1);
    }
    const overRecipients = await call(sender2, "POST", "/v1/pending-dms", {
      recipient: nextAccount(),
      count: 1,
    });
    expect(overRecipients.statusCode).toBe(429);

    // 3. Per-recipient distinct sender cap (100 senders)
    const popularRecipient = nextAccount();
    for (let i = 0; i < PENDING_DM_MAX_SENDERS_PER_RECIPIENT; i++) {
      await upsertPendingDm(api().db, nextAccount(), popularRecipient, 1);
    }
    const extraSender = await session();
    // Recipient cap policy: all 100 existing senders are unrelated strangers, so the
    // oldest stranger is evicted and the new sender is admitted (no lock-out).
    const overSenders = await call(extraSender, "POST", "/v1/pending-dms", {
      recipient: popularRecipient,
      count: 1,
    });
    expect(overSenders.statusCode).toBe(200);
    const inbox = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.recipientAccount, popularRecipient));
    expect(inbox.length).toBe(PENDING_DM_MAX_SENDERS_PER_RECIPIENT);
    expect(inbox.map((r) => r.senderAccount)).toContain(extraSender.account);
    expect(PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY).toBe(200);
  });

  it("sweeps expired rows in bounded batches and preserves unexpired rows", async () => {
    const sender = await session();
    const expiredTarget1 = nextAccount();
    const expiredTarget2 = nextAccount();
    const freshTarget = nextAccount();

    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    await api().db.insert(pendingDms).values([
      {
        id: `exp1_${Date.now()}`,
        senderAccount: sender.account,
        recipientAccount: expiredTarget1,
        messageCount: 2,
        firstAt: past,
        lastAt: past,
        expiresAt: past,
      },
      {
        id: `exp2_${Date.now()}`,
        senderAccount: sender.account,
        recipientAccount: expiredTarget2,
        messageCount: 3,
        firstAt: past,
        lastAt: past,
        expiresAt: past,
      },
      {
        id: `fresh_${Date.now()}`,
        senderAccount: sender.account,
        recipientAccount: freshTarget,
        messageCount: 1,
        firstAt: now,
        lastAt: now,
        expiresAt: future,
      },
    ]);

    // Bounded batch size = 1 deletes at most 1 expired row.
    const swept1 = await sweepExpiredPendingDms(api().db, now, 1);
    expect(swept1).toBe(1);

    // Cleanup worker sweeps remaining expired rows.
    const counts = await cleanupEphemeralTables(api().db, now);
    expect(counts.pendingDms).toBeGreaterThanOrEqual(1);

    // Unexpired row still exists; expired rows are gone.
    const remaining = PendingDmsListResponseSchema.parse(
      (await call(sender, "GET", "/v1/pending-dms")).json(),
    );
    const recipients = remaining.outgoing.map((r) => r.recipient);
    expect(recipients).toContain(freshTarget);
    expect(recipients).not.toContain(expiredTarget1);
    expect(recipients).not.toContain(expiredTarget2);

    // Verify daily usage rows older than 2 days are also pruned.
    await api().db
      .insert(pendingDmDailyUsage)
      .values({ senderAccount: sender.account, day: "2020-01-01", count: 5 })
      .onConflictDoNothing();
    await sweepExpiredPendingDms(api().db, now, 100);
    const oldUsage = await api().db
      .select()
      .from(pendingDmDailyUsage)
      .where(eq(pendingDmDailyUsage.day, "2020-01-01"));
    expect(oldUsage).toHaveLength(0);
  });

  it("keeps every quota atomic under concurrent upserts (daily, sender recipients, recipient senders)", async () => {
    // 1. Daily cap: 30 concurrent upserts of 50 = 1500 requested against 200/day.
    const dailySender = nextAccount();
    const dailyTarget = nextAccount();
    const daily = await Promise.allSettled(
      Array.from({ length: 30 }, () => upsertPendingDm(api().db, dailySender, dailyTarget, 50)),
    );
    const dailyOk = daily.filter((r) => r.status === "fulfilled").length;
    expect(dailyOk).toBe(PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY / PENDING_DM_COUNT_MAX);
    const usage = await api().db
      .select()
      .from(pendingDmDailyUsage)
      .where(eq(pendingDmDailyUsage.senderAccount, dailySender));
    expect(usage[0]?.count).toBe(PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY);
    const dailyRow = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.senderAccount, dailySender));
    expect(dailyRow[0]?.messageCount).toBe(PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY);

    // 2. Per-sender open recipient cap: 60 concurrent distinct recipients against 50.
    const fanoutSender = nextAccount();
    const fanout = await Promise.allSettled(
      Array.from({ length: 60 }, () => upsertPendingDm(api().db, fanoutSender, nextAccount(), 1)),
    );
    expect(fanout.filter((r) => r.status === "fulfilled").length).toBe(
      PENDING_DM_MAX_RECIPIENTS_PER_SENDER,
    );
    const openRecipients = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.senderAccount, fanoutSender));
    expect(openRecipients.length).toBe(PENDING_DM_MAX_RECIPIENTS_PER_SENDER);

    // 3. Per-recipient sender cap with every existing sender related (accepted friends),
    //    so nothing is evictable: 10 concurrent new senders against a full inbox of 100.
    const popular = nextAccount();
    const related: string[] = [];
    for (let i = 0; i < PENDING_DM_MAX_SENDERS_PER_RECIPIENT; i++) {
      const s = nextAccount();
      related.push(s);
      await upsertPendingDm(api().db, s, popular, 1);
      await api().sql.unsafe(
        "INSERT INTO friend_requests (id, from_account, to_account, status) VALUES ($1, $2, $3, 'accepted')",
        ["fr_" + s + "_" + popular, s, popular],
      );
    }
    const extra = await Promise.allSettled(
      Array.from({ length: 10 }, () => upsertPendingDm(api().db, nextAccount(), popular, 1)),
    );
    expect(extra.filter((r) => r.status === "fulfilled").length).toBe(0);
    const inbox = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.recipientAccount, popular));
    expect(inbox.length).toBe(PENDING_DM_MAX_SENDERS_PER_RECIPIENT);
    expect(new Set(inbox.map((r) => r.senderAccount))).toEqual(new Set(related));
  });

  it("recipient cap evicts the oldest unrelated sender instead of locking out new senders", async () => {
    const recipient = nextAccount();
    const friend = nextAccount();
    await api().sql.unsafe(
      "INSERT INTO friend_requests (id, from_account, to_account, status) VALUES ($1, $2, $3, 'accepted')",
      ["fr_friend_" + recipient, friend, recipient],
    );
    // Friend is the oldest row; it must survive eviction.
    await upsertPendingDm(api().db, friend, recipient, 1);
    const strangers: string[] = [];
    for (let i = 1; i < PENDING_DM_MAX_SENDERS_PER_RECIPIENT; i++) {
      const s = nextAccount();
      strangers.push(s);
      await upsertPendingDm(api().db, s, recipient, 1);
      await api().db
        .update(pendingDms)
        .set({ firstAt: new Date(Date.now() - (1000 - i) * 60_000) })
        .where(and(eq(pendingDms.senderAccount, s), eq(pendingDms.recipientAccount, recipient)));
    }
    await api().db
      .update(pendingDms)
      .set({ firstAt: new Date(Date.now() - 5000 * 60_000) })
      .where(and(eq(pendingDms.senderAccount, friend), eq(pendingDms.recipientAccount, recipient)));

    const legitimate = nextAccount();
    const res = await upsertPendingDm(api().db, legitimate, recipient, 1);
    expect(res.pending.recipient).toBe(recipient);

    const rows = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.recipientAccount, recipient));
    const senders = rows.map((r) => r.senderAccount);
    expect(rows.length).toBe(PENDING_DM_MAX_SENDERS_PER_RECIPIENT);
    expect(senders).toContain(friend);
    expect(senders).toContain(legitimate);
    expect(senders).not.toContain(strangers[0]);

    // Concurrent new senders never push the inbox past the cap.
    await Promise.allSettled(
      Array.from({ length: 15 }, () => upsertPendingDm(api().db, nextAccount(), recipient, 1)),
    );
    const after = await api().db
      .select()
      .from(pendingDms)
      .where(eq(pendingDms.recipientAccount, recipient));
    expect(after.length).toBe(PENDING_DM_MAX_SENDERS_PER_RECIPIENT);
    expect(after.map((r) => r.senderAccount)).toContain(friend);
  });

  it("limits pending DM writes per IP", async () => {
    const ip = "198.51.100." + String(Math.floor(Math.random() * 200) + 1);
    let limited = 0;
    let ok = 0;
    // session() resets the limiter, so create every sender up front.
    const senders: Session[] = [];
    for (let i = 0; i < PENDING_DM_IP_WRITE_LIMIT + 3; i++) senders.push(await session());
    rateLimiter.reset();
    for (const who of senders) {
      const res = await api().app.inject({
        method: "POST",
        url: "/v1/pending-dms",
        headers: { authorization: "Bearer " + who.access, "x-forwarded-for": ip },
        payload: { recipient: nextAccount(), count: 1 },
      });
      if (res.statusCode === 429) limited += 1;
      else if (res.statusCode === 200) ok += 1;
    }
    expect(ok).toBe(PENDING_DM_IP_WRITE_LIMIT);
    expect(limited).toBe(3);

    // A different IP is unaffected.
    const other = await session();
    const otherRes = await api().app.inject({
      method: "POST",
      url: "/v1/pending-dms",
      headers: { authorization: "Bearer " + other.access, "x-forwarded-for": "203.0.113.77" },
      payload: { recipient: nextAccount(), count: 1 },
    });
    expect(otherRes.statusCode).toBe(200);
  });

  it("lets the recipient dismiss an incoming waiting row with same-404 responses", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const up = await call(alice, "POST", "/v1/pending-dms", { recipient: bob.account, count: 2 });
    expect(up.statusCode).toBe(200);

    // Not the recipient (Carol) and the sender (Alice) get the same 404 as an unknown sender.
    const byCarol = await call(carol, "POST", "/v1/pending-dms/incoming/" + alice.account + "/dismiss");
    const byAlice = await call(alice, "POST", "/v1/pending-dms/incoming/" + bob.account + "/dismiss");
    const unknown = await call(bob, "POST", "/v1/pending-dms/incoming/" + carol.account + "/dismiss");
    expect(byCarol.statusCode).toBe(404);
    expect(byAlice.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    expect(byCarol.json()).toEqual(unknown.json());
    expect(byAlice.json()).toEqual(unknown.json());
    const unauth = await call(null, "POST", "/v1/pending-dms/incoming/" + alice.account + "/dismiss");
    expect(unauth.statusCode).toBe(401);

    const dismiss = await call(bob, "POST", "/v1/pending-dms/incoming/" + alice.account + "/dismiss");
    expect(dismiss.statusCode).toBe(200);
    expect(dismiss.json()).toEqual({ dismissed: true, sender: alice.account });

    const bobList = PendingDmsListResponseSchema.parse((await call(bob, "GET", "/v1/pending-dms")).json());
    expect(bobList.incoming).toHaveLength(0);
    // Sender's outgoing row is untouched.
    const aliceList = PendingDmsListResponseSchema.parse((await call(alice, "GET", "/v1/pending-dms")).json());
    expect(aliceList.outgoing.map((r) => r.recipient)).toContain(bob.account);

    // Idempotent while dismissed.
    const again = await call(bob, "POST", "/v1/pending-dms/incoming/" + alice.account + "/dismiss");
    expect(again.statusCode).toBe(200);

    // New activity from the sender resurfaces the row.
    await call(alice, "POST", "/v1/pending-dms", { recipient: bob.account, count: 1 });
    const resurfaced = PendingDmsListResponseSchema.parse((await call(bob, "GET", "/v1/pending-dms")).json());
    expect(resurfaced.incoming.map((r) => r.sender)).toContain(alice.account);
  });

  it("rejects unknown fields on pending DM request bodies", async () => {
    const alice = await session();
    const res = await call(alice, "POST", "/v1/pending-dms", {
      recipient: nextAccount(),
      count: 1,
      plaintext: "should not be accepted",
    });
    expect(res.statusCode).toBe(400);
  });

});
