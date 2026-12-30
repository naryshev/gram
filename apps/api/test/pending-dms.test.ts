import { eq } from "drizzle-orm";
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
    const overSenders = await call(extraSender, "POST", "/v1/pending-dms", {
      recipient: popularRecipient,
      count: 1,
    });
    expect(overSenders.statusCode).toBe(429);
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
});
