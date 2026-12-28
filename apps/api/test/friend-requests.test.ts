import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { acl, conversations, friendRequests } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import { dmPairKey } from "../src/relay/service.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

type Ctx = Awaited<ReturnType<typeof setupApi>>;

interface Session {
  account: string;
  access: string;
}

let counter = 0;
function nextAccount(): string {
  counter += 1;
  return `0.0.${Date.now()}${String(counter).padStart(4, "0")}`;
}

describe("friend & message requests", () => {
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
    // Challenge issuance is IP rate limited (20/min); tests create many sessions.
    rateLimiter.reset();
    const account = nextAccount();
    const tokens = await issueAccess(api(), account, generateDevice());
    return { account, access: tokens.access };
  }

  function call(
    who: Session | null,
    method: "GET" | "POST" | "DELETE",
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

  async function dmFor(a: string, b: string) {
    return api()
      .db.select()
      .from(conversations)
      .where(eq(conversations.dmPairKey, dmPairKey(a, b)));
  }

  it("requires authentication on every endpoint", async () => {
    for (const [method, url] of [
      ["POST", "/v1/friend-requests"],
      ["GET", "/v1/friend-requests"],
      ["POST", "/v1/friend-requests/abc/accept"],
      ["POST", "/v1/friend-requests/abc/decline"],
      ["DELETE", "/v1/friends/0.0.5"],
    ] as const) {
      const res = await call(
        null,
        method,
        url,
        method === "POST" && url === "/v1/friend-requests" ? { toAccount: "0.0.5" } : undefined,
      );
      expect(res.statusCode).toBe(401);
    }
  });

  it("creates a pending request with a trimmed intro message", async () => {
    const alice = await session();
    const bob = await session();
    const res = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "  hi bob, it's alice " + String.fromCharCode(0),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.request).toMatchObject({
      fromAccount: alice.account,
      toAccount: bob.account,
      introMessage: "hi bob, it's alice",
      status: "pending",
      conversationId: null,
    });
    expect(body.conversationId).toBeNull();
    expect(typeof body.request.createdAt).toBe("string");

    const bobList = (await call(bob, "GET", "/v1/friend-requests")).json();
    expect(bobList.incoming.map((r: { id: string }) => r.id)).toEqual([body.request.id]);
    expect(bobList.incoming[0].introMessage).toBe("hi bob, it's alice");
    const aliceList = (await call(alice, "GET", "/v1/friend-requests")).json();
    expect(aliceList.outgoing.map((r: { id: string }) => r.id)).toEqual([body.request.id]);
    expect(aliceList.incoming).toEqual([]);
  });

  it("creates a pending request without intro, mapping whitespace-only to null", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const none = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    expect(none.statusCode).toBe(201);
    expect(none.json().request.introMessage).toBeNull();
    const blank = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: carol.account,
      introMessage: "   \t ",
    });
    expect(blank.statusCode).toBe(201);
    expect(blank.json().request.introMessage).toBeNull();
  });

  it("accepts a 500-character intro and rejects 501 characters", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const ok = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "x".repeat(500),
    });
    expect(ok.statusCode).toBe(201);
    const tooLong = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: carol.account,
      introMessage: `  ${"y".repeat(501)}  `,
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it("rejects self-requests and 0x EVM addresses", async () => {
    const alice = await session();
    const self = await call(alice, "POST", "/v1/friend-requests", { toAccount: alice.account });
    expect(self.statusCode).toBe(400);
    const evm = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: "0x000000000000000000000000000000000000dead",
    });
    expect(evm.statusCode).toBe(400);
    expect(evm.json().error.code).toBe("INVALID_ACCOUNT");
    const del = await call(
      alice,
      "DELETE",
      "/v1/friends/0x000000000000000000000000000000000000dead",
    );
    expect(del.statusCode).toBe(400);
    expect(del.json().error.code).toBe("INVALID_ACCOUNT");
  });

  it("returns an existing outgoing pending request idempotently and allows re-request after decline", async () => {
    const alice = await session();
    const bob = await session();
    const first = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "first",
    });
    expect(first.statusCode).toBe(201);
    const dup = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "changed",
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().request.id).toBe(first.json().request.id);
    expect(dup.json().request.introMessage).toBe("first");

    const declined = await call(
      bob,
      "POST",
      `/v1/friend-requests/${first.json().request.id}/decline`,
    );
    expect(declined.statusCode).toBe(200);
    expect(declined.json().request.status).toBe("declined");
    const again = await call(bob, "POST", `/v1/friend-requests/${first.json().request.id}/decline`);
    expect(again.statusCode).toBe(409);

    const retry = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    expect(retry.statusCode).toBe(201);
    expect(retry.json().request.id).not.toBe(first.json().request.id);
  });

  it("lets the sender cancel their own outgoing pending request", async () => {
    const alice = await session();
    const bob = await session();
    const created = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    const id = created.json().request.id;
    const cancel = await call(alice, "POST", `/v1/friend-requests/${id}/decline`);
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().request.status).toBe("declined");
    expect((await call(bob, "GET", "/v1/friend-requests")).json().incoming).toEqual([]);
  });

  it("recipient accepts: marks accepted, creates the dm_pair_key DM, 409 on second accept", async () => {
    const alice = await session();
    const bob = await session();
    const created = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "hello",
    });
    const id = created.json().request.id;
    const accepted = await call(bob, "POST", `/v1/friend-requests/${id}/accept`);
    expect(accepted.statusCode).toBe(200);
    const body = accepted.json();
    expect(body.request.status).toBe("accepted");
    expect(body.conversationId).toBeTruthy();
    expect(body.request.conversationId).toBe(body.conversationId);

    const dms = await dmFor(alice.account, bob.account);
    expect(dms).toHaveLength(1);
    expect(dms[0]!.id).toBe(body.conversationId);
    expect(dms[0]!.kind).toBe("dm");
    const members = await api()
      .db.select()
      .from(acl)
      .where(eq(acl.conversationId, body.conversationId));
    expect(members.map((m) => m.account).sort()).toEqual([alice.account, bob.account].sort());

    expect((await call(bob, "POST", `/v1/friend-requests/${id}/accept`)).statusCode).toBe(409);
    expect((await call(bob, "POST", `/v1/friend-requests/${id}/decline`)).statusCode).toBe(409);

    for (const who of [alice, bob]) {
      const list = (await call(who, "GET", "/v1/friend-requests")).json();
      expect(list.friends.map((r: { id: string }) => r.id)).toEqual([id]);
      expect(list.incoming).toEqual([]);
      expect(list.outgoing).toEqual([]);
    }
  });

  it("reuses an existing DM conversation created via POST /v1/dms", async () => {
    const alice = await session();
    const bob = await session();
    const dm = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dm.statusCode).toBe(200);
    const created = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    const accepted = await call(
      bob,
      "POST",
      `/v1/friend-requests/${created.json().request.id}/accept`,
    );
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().conversationId).toBe(dm.json().conversationId);
    expect(await dmFor(alice.account, bob.account)).toHaveLength(1);
  });

  it("returns the accepted friendship idempotently when already friends (either direction)", async () => {
    const alice = await session();
    const bob = await session();
    const created = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    const accepted = await call(
      bob,
      "POST",
      `/v1/friend-requests/${created.json().request.id}/accept`,
    );
    const conversationId = accepted.json().conversationId;
    for (const [from, to] of [
      [alice, bob],
      [bob, alice],
    ] as const) {
      const res = await call(from, "POST", "/v1/friend-requests", { toAccount: to.account });
      expect(res.statusCode).toBe(200);
      expect(res.json().request.status).toBe("accepted");
      expect(res.json().request.id).toBe(created.json().request.id);
      expect(res.json().conversationId).toBe(conversationId);
    }
  });

  it("auto-accepts a reverse pending request and creates the mutual DM", async () => {
    const alice = await session();
    const bob = await session();
    const first = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "hi",
    });
    expect(first.statusCode).toBe(201);
    const reverse = await call(bob, "POST", "/v1/friend-requests", { toAccount: alice.account });
    expect(reverse.statusCode).toBe(200);
    expect(reverse.json().request.id).toBe(first.json().request.id);
    expect(reverse.json().request.status).toBe("accepted");
    expect(reverse.json().conversationId).toBeTruthy();
    expect(await dmFor(alice.account, bob.account)).toHaveLength(1);
  });

  it("never creates two pending rows under concurrent A->B and B->A requests", async () => {
    for (let round = 0; round < 5; round++) {
      const alice = await session();
      const bob = await session();
      const [ab, ba] = await Promise.all([
        call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account }),
        call(bob, "POST", "/v1/friend-requests", { toAccount: alice.account }),
      ]);
      expect([ab.statusCode, ba.statusCode].sort()).toEqual([200, 201]);
      const rows = await api()
        .db.select()
        .from(friendRequests)
        .where(and(eq(friendRequests.fromAccount, ab.json().request.fromAccount)));
      const pairRows = rows.filter(
        (r) => r.toAccount === alice.account || r.toAccount === bob.account,
      );
      expect(pairRows).toHaveLength(1);
      expect(pairRows[0]!.status).toBe("accepted");
      expect(pairRows[0]!.conversationId).toBeTruthy();
      expect(await dmFor(alice.account, bob.account)).toHaveLength(1);
    }
  });

  it("deduplicates concurrent duplicate requests from the same sender", async () => {
    const alice = await session();
    const bob = await session();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.json().request.id)).size).toBe(1);
  });

  it("enforces strict BOLA on accept, decline, and list", async () => {
    const alice = await session();
    const bob = await session();
    const mallory = await session();
    const created = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "secret intro",
    });
    const id = created.json().request.id;

    expect((await call(mallory, "POST", `/v1/friend-requests/${id}/accept`)).statusCode).toBe(403);
    expect((await call(alice, "POST", `/v1/friend-requests/${id}/accept`)).statusCode).toBe(403);
    expect((await call(mallory, "POST", `/v1/friend-requests/${id}/decline`)).statusCode).toBe(403);
    expect(
      (await call(mallory, "POST", "/v1/friend-requests/does-not-exist/accept")).statusCode,
    ).toBe(404);
    expect((await call(bob, "POST", "/v1/friend-requests/does-not-exist/decline")).statusCode).toBe(
      404,
    );

    const mList = (await call(mallory, "GET", "/v1/friend-requests")).json();
    expect(mList).toEqual({ incoming: [], outgoing: [], friends: [] });
    expect(JSON.stringify(mList)).not.toContain("secret intro");

    const still = await api().db.select().from(friendRequests).where(eq(friendRequests.id, id));
    expect(still[0]!.status).toBe("pending");
  });

  it("DELETE /v1/friends/:account removes the friendship for both sides and allows re-requesting", async () => {
    const alice = await session();
    const bob = await session();
    const mallory = await session();
    const created = await call(alice, "POST", "/v1/friend-requests", { toAccount: bob.account });
    await call(bob, "POST", `/v1/friend-requests/${created.json().request.id}/accept`);

    expect((await call(mallory, "DELETE", `/v1/friends/${alice.account}`)).statusCode).toBe(404);
    // bob removes using alice's account (reverse direction of the stored row)
    const removed = await call(bob, "DELETE", `/v1/friends/${alice.account}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ removed: true });
    expect((await call(alice, "DELETE", `/v1/friends/${bob.account}`)).statusCode).toBe(404);
    for (const who of [alice, bob]) {
      expect((await call(who, "GET", "/v1/friend-requests")).json().friends).toEqual([]);
    }
    const retry = await call(bob, "POST", "/v1/friend-requests", { toAccount: alice.account });
    expect(retry.statusCode).toBe(201);
  });

  it("rate limits friend request creation to 20 per hour per account", async () => {
    const alice = await session();
    const targets = Array.from({ length: 21 }, () => nextAccount());
    for (let i = 0; i < 20; i++) {
      const res = await call(alice, "POST", "/v1/friend-requests", { toAccount: targets[i] });
      expect(res.statusCode).toBe(201);
    }
    const limited = await call(alice, "POST", "/v1/friend-requests", { toAccount: targets[20] });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
    const bob = await session();
    expect(
      (await call(bob, "POST", "/v1/friend-requests", { toAccount: targets[20] })).statusCode,
    ).toBe(201);
  });

  it("fresh database has migration 0010 applied with its constraints", async () => {
    const applied = await api()
      .sql`SELECT id FROM schema_migrations WHERE id = '0010_friend_requests.sql'`;
    expect(applied).toHaveLength(1);
    const idx = await api()
      .sql`SELECT indexname FROM pg_indexes WHERE tablename = 'friend_requests'`;
    const names = idx.map((r) => r.indexname as string);
    expect(names).toEqual(
      expect.arrayContaining([
        "friend_requests_pending_pair_uidx",
        "friend_requests_accepted_pair_uidx",
        "friend_requests_to_status_created_idx",
        "friend_requests_from_status_created_idx",
      ]),
    );
    await expect(
      api()
        .sql`INSERT INTO friend_requests (id, from_account, to_account, status) VALUES ('self-x', '0.0.1', '0.0.1', 'pending')`,
    ).rejects.toThrow();
    await expect(
      api()
        .sql`INSERT INTO friend_requests (id, from_account, to_account, status) VALUES ('bad-x', '0.0.1', '0.0.2', 'blocked')`,
    ).rejects.toThrow();
    await expect(
      api()
        .sql`INSERT INTO friend_requests (id, from_account, to_account, intro_message, status) VALUES ('long-x', '0.0.1', '0.0.2', ${"z".repeat(501)}, 'pending')`,
    ).rejects.toThrow();
  });

  it("B1: 24 concurrent accepts on distinct pairs never deadlock the pool", async () => {
    const pairs: Array<{ from: Session; to: Session; id: string }> = [];
    for (let i = 0; i < 24; i++) {
      const from = await session();
      const to = await session();
      const created = await call(from, "POST", "/v1/friend-requests", {
        toAccount: to.account,
        introMessage: "concurrent",
      });
      expect(created.statusCode).toBe(201);
      pairs.push({ from, to, id: created.json().request.id });
    }
    const started = Date.now();
    const results = await Promise.race([
      Promise.all(pairs.map((p) => call(p.to, "POST", `/v1/friend-requests/${p.id}/accept`))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
    ]);
    expect(results, "accepts deadlocked the connection pool").not.toBeNull();
    expect(Date.now() - started).toBeLessThan(20_000);
    for (const res of results!) {
      expect(res.statusCode).toBe(200);
      expect(res.json().conversationId).toBeTruthy();
    }
    for (const p of pairs) {
      const dms = await dmFor(p.from.account, p.to.account);
      expect(dms).toHaveLength(1);
    }
    // Pool is healthy afterwards.
    const list = await call(pairs[0]!.from, "GET", "/v1/friend-requests");
    expect(list.statusCode).toBe(200);
  }, 40_000);

  it("B1: 24 concurrent mutual auto-accepts never deadlock the pool", async () => {
    const pairs: Array<{ a: Session; b: Session }> = [];
    for (let i = 0; i < 24; i++) {
      const a = await session();
      const b = await session();
      const created = await call(a, "POST", "/v1/friend-requests", { toAccount: b.account });
      expect(created.statusCode).toBe(201);
      pairs.push({ a, b });
    }
    const results = await Promise.race([
      Promise.all(
        pairs.map((p) => call(p.b, "POST", "/v1/friend-requests", { toAccount: p.a.account })),
      ),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
    ]);
    expect(results, "auto-accepts deadlocked the connection pool").not.toBeNull();
    for (const res of results!) {
      expect(res.statusCode).toBe(200);
      expect(res.json().request.status).toBe("accepted");
    }
  }, 40_000);

  it("strips control and bidi override characters from introMessage", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const rlo = String.fromCharCode(0x202e);
    const esc = String.fromCharCode(0x1b);
    const res = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: `hi ${rlo}bob${esc}[31m\nline${String.fromCharCode(0x2066)}2`,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().request.introMessage).toBe("hi bob[31m\nline2");
    const onlyUnsafe = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: carol.account,
      introMessage: ` ${rlo}${String.fromCharCode(0x200f)} `,
    });
    expect(onlyUnsafe.statusCode).toBe(201);
    expect(onlyUnsafe.json().request.introMessage).toBeNull();
  });

  it("clears intro_message on decline, cancel, and friend removal", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const dave = await session();
    const introOf = async (id: string) => {
      const rows = await api()
        .sql`SELECT status, intro_message FROM friend_requests WHERE id = ${id}`;
      return rows[0]!;
    };

    const declined = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: bob.account,
      introMessage: "decline me",
    });
    const declinedId = declined.json().request.id;
    const d = await call(bob, "POST", `/v1/friend-requests/${declinedId}/decline`);
    expect(d.statusCode).toBe(200);
    expect(d.json().request.introMessage).toBeNull();
    expect((await introOf(declinedId)).intro_message).toBeNull();

    const cancelled = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: carol.account,
      introMessage: "cancel me",
    });
    const cancelledId = cancelled.json().request.id;
    expect(
      (await call(alice, "POST", `/v1/friend-requests/${cancelledId}/decline`)).statusCode,
    ).toBe(200);
    expect((await introOf(cancelledId)).intro_message).toBeNull();

    const req = await call(alice, "POST", "/v1/friend-requests", {
      toAccount: dave.account,
      introMessage: "remove me",
    });
    const reqId = req.json().request.id;
    expect((await call(dave, "POST", `/v1/friend-requests/${reqId}/accept`)).statusCode).toBe(200);
    expect((await introOf(reqId)).intro_message).toBe("remove me");
    expect((await call(alice, "DELETE", `/v1/friends/${dave.account}`)).statusCode).toBe(200);
    const removed = await introOf(reqId);
    expect(removed.status).toBe("declined");
    expect(removed.intro_message).toBeNull();
  });
});
