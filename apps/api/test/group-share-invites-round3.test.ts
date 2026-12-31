import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  conversationPendingMembers,
  conversationRemovals,
  serverMembers,
  serverRemovals,
} from "../src/db/schema.js";

function URL_SERVER(id: string) {
  return `/v1/servers/${id}/invites`;
}
function URL_MEMBER(id: string, a: string) {
  return `/v1/servers/${id}/members/${a}`;
}
function URL_ROLE(id: string, a: string) {
  return `/v1/servers/${id}/members/${a}/role`;
}
function URL_COMPLETE(id: string) {
  return `/v1/conversations/${id}/pending/complete`;
}
function URL_PENDING(id: string, a: string) {
  return `/v1/conversations/${id}/pending/${a}`;
}
function URL_ADD_PENDING(id: string) {
  return `/v1/conversations/${id}/pending`;
}
function URL_DELETE_SERVER(id: string) {
  return `/v1/servers/${id}`;
}

describe("Targeted community invites security round 3", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 880000;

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
    expect(
      (await call(owner, "POST", `/v1/servers/${serverId}/groups/${conversationId}`)).statusCode,
    ).toBe(204);
  }

  async function joinCommunity(user: User, admin: User, serverId: string) {
    const inv = await call(admin, "POST", `/v1/servers/${serverId}/invites`);
    expect(inv.statusCode).toBe(200);
    const res = await call(
      user,
      "POST",
      `/v1/invites/${(inv.json() as { code: string }).code}/join`,
    );
    expect(res.statusCode).toBe(200);
  }

  async function targeted(
    user: User,
    serverId: string,
    target: string,
    extra: Record<string, unknown> = {},
  ) {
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

  async function communityStatus(serverId: string, account: string) {
    const rows = await ctx.db
      .select({ status: serverMembers.status })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));
    return rows[0]?.status ?? null;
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

  async function setupGroup() {
    const owner = await createUser();
    const member = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "Round 3");
    await attach(owner, c.id, groupId);
    await joinCommunity(member, owner, c.id);
    return { owner, member, c, groupId };
  }

  async function kicks(serverId: string, account: string) {
    return ctx.db
      .select()
      .from(serverRemovals)
      .where(and(eq(serverRemovals.serverId, serverId), eq(serverRemovals.account, account)));
  }

  async function groupRemovals(conversationId: string, account: string) {
    return ctx.db
      .select()
      .from(conversationRemovals)
      .where(
        and(
          eq(conversationRemovals.conversationId, conversationId),
          eq(conversationRemovals.account, account),
        ),
      );
  }

  async function untargeted(owner: User, serverId: string, extra?: Record<string, unknown>) {
    const res = await call(owner, "POST", URL_SERVER(serverId), extra);
    expect(res.statusCode).toBe(200);
    return (res.json() as { code: string }).code;
  }

  it("R2-B1: a kick blocks old targeted and untargeted links; a new admin link still works", async () => {
    const { owner, member, c, groupId } = await setupGroup();
    const oldTargeted = await targeted(owner, c.id, groupId);
    const oldUntargeted = await untargeted(owner, c.id);
    expect((await redeem(member, oldTargeted)).json()).toMatchObject({ targetGroup: "pending" });
    expect((await call(owner, "DELETE", URL_MEMBER(c.id, member.account))).statusCode).toBe(204);

    const deniedUntargeted = await redeem(member, oldUntargeted);
    expect(deniedUntargeted.statusCode).toBe(410);
    expect(await communityStatus(c.id, member.account)).toBe(null);
    expect(await kicks(c.id, member.account)).toHaveLength(1);

    const denied = await redeem(member, oldTargeted);
    expect(denied.statusCode).toBe(410);
    expect(denied.json()).toMatchObject({ error: { code: "INVITE_REVOKED" } });
    expect(deniedUntargeted.json()).toEqual(denied.json());
    expect(await pending(groupId, member.account)).toHaveLength(0);

    const fresh = await untargeted(owner, c.id);
    const readmitted = await redeem(member, fresh);
    expect(readmitted.statusCode).toBe(200);
    expect(readmitted.json()).toMatchObject({ status: "member" });
    expect(await communityStatus(c.id, member.account)).toBe("member");
    expect(await kicks(c.id, member.account)).toHaveLength(1);
    expect((await redeem(member, oldTargeted)).statusCode).toBe(410);
  });

  it("R2-B1: admin approval clears the community kick, and direct re-add clears the group removal", async () => {
    const { owner, member, c, groupId } = await setupGroup();
    const oldTargeted = await targeted(owner, c.id, groupId);
    expect((await aclUpdate(owner, groupId, [member.account], [])).statusCode).toBe(200);
    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    expect(await groupRemovals(groupId, member.account)).toHaveLength(1);

    // Completing a self-service link entry does not clear the earlier group removal.
    const fresh = await targeted(owner, c.id, groupId);
    expect((await redeem(member, fresh)).json()).toMatchObject({ targetGroup: "pending" });
    const completed = await call(owner, "POST", URL_COMPLETE(groupId), { account: member.account });
    expect(completed.statusCode).toBe(200);
    expect(await groupRemovals(groupId, member.account)).toHaveLength(1);

    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    expect((await aclUpdate(owner, groupId, [member.account], [])).statusCode).toBe(200);
    expect(await groupRemovals(groupId, member.account)).toHaveLength(0);
    expect((await redeem(member, oldTargeted)).json()).toMatchObject({ targetGroup: "member" });

    expect((await call(owner, "DELETE", URL_MEMBER(c.id, member.account))).statusCode).toBe(204);
    const manual = await untargeted(owner, c.id, { autoApprove: false });
    expect((await redeem(member, manual)).json()).toMatchObject({ status: "pending" });
    expect(await kicks(c.id, member.account)).toHaveLength(1);

    const approved = await call(owner, "PUT", URL_ROLE(c.id, member.account), { role: "member" });
    expect(approved.statusCode).toBe(204);
    expect(await kicks(c.id, member.account)).toHaveLength(0);
  });

  it("queued-only users rejected through ACL or pending removal get a removal record", async () => {
    const { owner, member, c, groupId } = await setupGroup();
    const code = await targeted(owner, c.id, groupId);
    expect((await redeem(member, code)).json()).toMatchObject({ targetGroup: "pending" });

    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    expect(await pending(groupId, member.account)).toHaveLength(0);
    expect(await groupRemovals(groupId, member.account)).toHaveLength(1);

    const another = await targeted(owner, c.id, groupId);
    expect((await redeem(member, another)).json()).toMatchObject({ targetGroup: "pending" });
    const rejected = await call(owner, "DELETE", URL_PENDING(groupId, member.account));
    expect(rejected.statusCode).toBe(200);
    expect((await redeem(member, another)).json()).toMatchObject({ targetGroup: "skipped" });
    expect(await pending(groupId, member.account)).toHaveLength(0);
  });

  it("repeat redeem waits for the invite row and does not leave a pending row after revoke", async () => {
    const { owner, member, c, groupId } = await setupGroup();
    const code = await targeted(owner, c.id, groupId);
    expect((await redeem(member, code)).json()).toMatchObject({ targetGroup: "pending" });
    // Remove only the pending row to model a repeat redemption that would queue again.
    await ctx.db
      .delete(conversationPendingMembers)
      .where(eq(conversationPendingMembers.conversationId, groupId));

    const holder = await ctx.sql.reserve();
    try {
      await holder`BEGIN`;
      await holder`UPDATE invites SET revoked_at = now() WHERE code = ${code}`;
      let finished = false;
      const pendingRedeem = redeem(member, code).then((res) => {
        finished = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(finished).toBe(false);
      await holder`COMMIT`;
      expect((await pendingRedeem).statusCode).toBe(410);
    } finally {
      holder.release();
    }
    expect(await pending(groupId, member.account)).toHaveLength(0);
  });

  it("deleting a community purges invite-created pending rows and keeps manual ones", async () => {
    const { owner, member, c, groupId } = await setupGroup();
    const manual = await createUser();
    await joinCommunity(manual, owner, c.id);
    const code = await targeted(owner, c.id, groupId);
    expect((await redeem(member, code)).json()).toMatchObject({ targetGroup: "pending" });
    expect(
      (await call(owner, "POST", URL_ADD_PENDING(groupId), { account: manual.account })).statusCode,
    ).toBe(200);

    expect((await call(owner, "DELETE", URL_DELETE_SERVER(c.id))).statusCode).toBe(204);
    expect(await pending(groupId, member.account)).toHaveLength(0);
    expect(await pending(groupId, manual.account)).toHaveLength(1);
  });
});
