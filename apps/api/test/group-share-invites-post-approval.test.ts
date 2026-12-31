import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  conversationPendingMembers,
  conversationRemovals,
} from "../src/db/schema.js";


const url = {
  joinGroup: (s: string, g: string) => `/v1/servers/${s}/groups/${g}/join`,
  complete: (g: string) => `/v1/conversations/${g}/pending/complete`,
  server: (s: string) => `/v1/servers/${s}`,
  pending: (g: string) => `/v1/conversations/${g}/pending`,
};

describe("Targeted community invites post-approval fixes", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 890000;

  async function createUser() {
    acctSeq += 1;
    const account = "0.0." + acctSeq;
    const device = generateDevice();
    const tokens = await issueAccess(ctx, account, device);
    return { account, auth: { authorization: "Bearer " + tokens.access } };
  }
  type User = Awaited<ReturnType<typeof createUser>>;

  async function call(
    user: User,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: unknown,
  ) {
    return ctx.app.inject({
      method,
      url,
      headers: user.auth,
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  async function createCommunity(owner: User) {
    const res = await call(owner, "POST", "/v1/servers", { name: "Sec Share" });
    expect(res.statusCode).toBe(200);
    return res.json() as Server;
  }

  async function createGroup(owner: User, name: string) {
    const res = await call(owner, "POST", "/v1/groups", { members: [owner.account], name });
    expect(res.statusCode).toBe(200);
    return (res.json() as { conversationId: string }).conversationId;
  }

  async function attach(owner: User, serverId: string, conversationId: string) {
    expect((await call(owner, "POST", `/v1/servers/${serverId}/groups/${conversationId}`)).statusCode).toBe(204);
  }

  async function joinCommunity(user: User, admin: User, serverId: string) {
    const inv = await call(admin, "POST", `/v1/servers/${serverId}/invites`);
    expect(inv.statusCode).toBe(200);
    const res = await call(user, "POST", `/v1/invites/${(inv.json() as { code: string }).code}/join`);
    expect(res.statusCode).toBe(200);
  }

  async function targeted(user: User, serverId: string, target: string, extra: Record<string, unknown> = {}) {
    const res = await call(user, "POST", `/v1/servers/${serverId}/invites`, {
      targetConversationId: target,
      ...extra,
    });
    expect(res.statusCode).toBe(200);
    return (res.json() as { code: string }).code;
  }

  function redeem(user: User, code: string) {
    return call(user, "POST", `/v1/invites/${code}/join`);
  }

  function aclUpdate(user: User, id: string, add: string[], remove: string[]) {
    return call(user, "PUT", `/v1/conversations/${id}/acl`, { add, remove, sig: "c2ln" });
  }

  async function pending(conversationId: string, account: string) {
    return ctx.db
      .select()
      .from(conversationPendingMembers)
      .where(
        and(
          eq(conversationPendingMembers.conversationId, conversationId),
          eq(conversationPendingMembers.account, account),
        ),
      );
  }

  beforeAll(async () => {
    ctx = await setupApi();
  });
  beforeEach(() => {
    rateLimiter.reset();
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.sql.end();
  });

  async function removals(groupId: string, account: string) {
    return ctx.db
      .select()
      .from(conversationRemovals)
      .where(
        and(
          eq(conversationRemovals.conversationId, groupId),
          eq(conversationRemovals.account, account),
        ),
      );
  }

  it("concurrent community deletion and pending completion do not deadlock", async () => {
    const owner = await createUser();
    const member = await createUser();
    const deadlocks = async () => {
      const rows = await ctx.sql<{ deadlocks: number }[]>`SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()`;
      return rows[0]?.deadlocks ?? 0;
    };
    const before = await deadlocks();
    const statuses: number[] = [];
    const bodies: string[] = [];

    for (let i = 0; i < 40; i++) {
      rateLimiter.reset();
      const c = await createCommunity(owner);
      const groupId = await createGroup(owner, `Concurrent ${i}`);
      await attach(owner, c.id, groupId);
      await joinCommunity(member, owner, c.id);
      const code = await targeted(owner, c.id, groupId);
      expect((await redeem(member, code)).json()).toMatchObject({ targetGroup: "pending" });

      const del = () => call(owner, "DELETE", url.server(c.id));
      const complete = () => call(owner, "POST", url.complete(groupId), { account: member.account });
      const results =
        i % 2 === 0
          ? await Promise.all([del(), complete()])
          : await Promise.all([complete(), del()]);
      for (const res of results) {
        statuses.push(res.statusCode);
        if (res.statusCode >= 500) bodies.push(res.body);
      }
    }

    expect(bodies).toEqual([]);
    expect(statuses).toHaveLength(80);
    expect(statuses.filter((status) => status >= 500)).toHaveLength(0);
    expect(statuses.filter((status) => status === 204)).toHaveLength(40);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await deadlocks()).toBe(before);
  }, 120000);

  it("self-join completion keeps the removal record; an admin pending add clears it", async () => {
    const owner = await createUser();
    const member = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "Self join");
    await attach(owner, c.id, groupId);
    await joinCommunity(member, owner, c.id);
    const oldLink = await targeted(owner, c.id, groupId);
    expect((await aclUpdate(owner, groupId, [member.account], [])).statusCode).toBe(200);
    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    expect(await removals(groupId, member.account)).toHaveLength(1);

    expect((await call(member, "POST", url.joinGroup(c.id, groupId))).statusCode).toBe(200);
    expect((await pending(groupId, member.account))[0]?.adminAdded).toBe(false);
    expect(
      (await call(owner, "POST", url.complete(groupId), { account: member.account })).statusCode,
    ).toBe(200);
    expect(await removals(groupId, member.account)).toHaveLength(1);

    expect((await redeem(member, oldLink)).json()).toMatchObject({ targetGroup: "skipped" });
    expect(await pending(groupId, member.account)).toHaveLength(0);

    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    expect(
      (await call(owner, "POST", url.pending(groupId), { account: member.account })).statusCode,
    ).toBe(200);
    expect((await pending(groupId, member.account))[0]?.adminAdded).toBe(true);
    expect(
      (await call(owner, "POST", url.complete(groupId), { account: member.account })).statusCode,
    ).toBe(200);
    expect(await removals(groupId, member.account)).toHaveLength(0);
  });
});
