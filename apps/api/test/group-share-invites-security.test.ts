import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  acl,
  conversationPendingMembers,
  conversationRemovals,
  invites,
  serverMembers,
  serverRemovals,
} from "../src/db/schema.js";

describe("Targeted community invites security round 2", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 870000;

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

  async function communityStatus(serverId: string, account: string) {
    const rows = await ctx.db
      .select({ status: serverMembers.status })
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.account, account)));
    return rows[0]?.status ?? null;
  }

  async function uses(code: string) {
    const [row] = await ctx.db.select({ uses: invites.uses }).from(invites).where(eq(invites.code, code));
    return row?.uses ?? null;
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

  it("B1: skips the group when the creator lost group admin rights or left the community", async () => {
    const owner = await createUser();
    const groupAdmin = await createUser();
    const joiner = await createUser();
    const joiner2 = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "B1");
    await attach(owner, c.id, groupId);
    await joinCommunity(groupAdmin, owner, c.id);
    expect((await aclUpdate(owner, groupId, [groupAdmin.account], [])).statusCode).toBe(200);
    expect(
      (await aclUpdate(owner, groupId, [], [])).statusCode,
    ).toBe(200);
    // Promote the member to group admin directly.
    await ctx.db
      .update(acl)
      .set({ role: "admin" })
      .where(and(eq(acl.conversationId, groupId), eq(acl.account, groupAdmin.account)));

    const code = await targeted(groupAdmin, c.id, groupId);
    await ctx.db
      .update(acl)
      .set({ role: "member" })
      .where(and(eq(acl.conversationId, groupId), eq(acl.account, groupAdmin.account)));

    const res = await redeem(joiner, code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending", targetGroup: "skipped" });
    expect(await pending(groupId, joiner.account)).toHaveLength(0);

    void joiner2;
  });

  it("B1: skips the group when the creator is kicked from the community", async () => {
    const owner = await createUser();
    const creator = await createUser();
    const joiner = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "B1 kick");
    await attach(owner, c.id, groupId);
    await joinCommunity(creator, owner, c.id);
    expect((await aclUpdate(owner, groupId, [creator.account], [])).statusCode).toBe(200);
    await ctx.db
      .update(acl)
      .set({ role: "admin" })
      .where(and(eq(acl.conversationId, groupId), eq(acl.account, creator.account)));
    const code = await targeted(creator, c.id, groupId);
    expect((await call(owner, "DELETE", `/v1/servers/${c.id}/members/${creator.account}`)).statusCode).toBe(204);

    const res = await redeem(joiner, code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ targetGroup: "skipped" });
    expect(await pending(groupId, joiner.account)).toHaveLength(0);
  });

  it("B2: a member removed from the group after the invite cannot be re-queued by that link", async () => {
    const owner = await createUser();
    const member = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "B2 group");
    await attach(owner, c.id, groupId);
    await joinCommunity(member, owner, c.id);
    expect((await aclUpdate(owner, groupId, [member.account], [])).statusCode).toBe(200);
    const code = await targeted(owner, c.id, groupId);
    expect((await aclUpdate(owner, groupId, [], [member.account])).statusCode).toBe(200);
    const removals = await ctx.db
      .select()
      .from(conversationRemovals)
      .where(and(eq(conversationRemovals.conversationId, groupId), eq(conversationRemovals.account, member.account)));
    expect(removals).toHaveLength(1);

    const res = await redeem(member, code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "member", targetGroup: "skipped" });
    expect(await pending(groupId, member.account)).toHaveLength(0);

    // A fresh invite created after the removal can queue them again.
    await new Promise((r) => setTimeout(r, 20));
    const fresh = await targeted(owner, c.id, groupId);
    const again = await redeem(member, fresh);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ targetGroup: "pending" });

    // Direct re-add clears the removal row.
    await ctx.db.delete(conversationPendingMembers).where(eq(conversationPendingMembers.account, member.account));
    expect((await aclUpdate(owner, groupId, [member.account], [])).statusCode).toBe(200);
    const cleared = await ctx.db
      .select()
      .from(conversationRemovals)
      .where(and(eq(conversationRemovals.conversationId, groupId), eq(conversationRemovals.account, member.account)));
    expect(cleared).toHaveLength(0);
  });

  it("B2: a community kick after the invite denies redeem with the revoked-link error", async () => {
    const owner = await createUser();
    const member = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "B2 kick");
    await attach(owner, c.id, groupId);
    await joinCommunity(member, owner, c.id);
    const code = await targeted(owner, c.id, groupId);
    expect((await call(owner, "DELETE", `/v1/servers/${c.id}/members/${member.account}`)).statusCode).toBe(204);
    const kicks = await ctx.db
      .select()
      .from(serverRemovals)
      .where(and(eq(serverRemovals.serverId, c.id), eq(serverRemovals.account, member.account)));
    expect(kicks).toHaveLength(1);

    const denied = await redeem(member, code);
    expect(denied.statusCode).toBe(410);
    expect(denied.json()).toMatchObject({ error: { code: "INVITE_REVOKED" } });
    expect(await communityStatus(c.id, member.account)).toBe(null);

    await new Promise((r) => setTimeout(r, 20));
    const fresh = await targeted(owner, c.id, groupId);
    const ok = await redeem(member, fresh);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: "member" });
  });

  it("B3: a targeted link from a non-admin community member joins as pending and skips the group", async () => {
    const owner = await createUser();
    const groupOwner = await createUser();
    const joiner = await createUser();
    const c = await createCommunity(owner);
    await joinCommunity(groupOwner, owner, c.id);
    const groupId = await createGroup(owner, "B3");
    await attach(owner, c.id, groupId);
    await ctx.db.insert(acl).values({ conversationId: groupId, account: groupOwner.account, role: "owner" });
    await ctx.db.delete(acl).where(and(eq(acl.conversationId, groupId), eq(acl.account, owner.account)));
    const code = await targeted(groupOwner, c.id, groupId);

    const res = await redeem(joiner, code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending", targetGroup: "skipped" });
    expect(await communityStatus(c.id, joiner.account)).toBe("pending");
    expect(await pending(groupId, joiner.account)).toHaveLength(0);
  });

  it("C1: an existing member consumes a use on a targeted link, and an exhausted link is rejected", async () => {
    const owner = await createUser();
    const a = await createUser();
    const b = await createUser();
    const c = await createCommunity(owner);
    await joinCommunity(a, owner, c.id);
    await joinCommunity(b, owner, c.id);
    const code = await targeted(owner, c.id, c.generalConversationId!, { maxUses: 1 });
    const first = await redeem(a, code);
    expect(first.statusCode).toBe(200);
    expect(await uses(code)).toBe(1);
    const second = await redeem(b, code);
    expect(second.statusCode).toBe(410);
    expect(await pending(c.generalConversationId!, b.account)).toHaveLength(0);
  });

  it("C2: the creator can revoke their own link and unfinished pending rows from it are deleted", async () => {
    const owner = await createUser();
    const creator = await createUser();
    const joiner = await createUser();
    const stranger = await createUser();
    const c = await createCommunity(owner);
    await joinCommunity(creator, owner, c.id);
    await joinCommunity(stranger, owner, c.id);
    const groupId = await createGroup(owner, "C2");
    await attach(owner, c.id, groupId);
    await ctx.db.insert(acl).values({ conversationId: groupId, account: creator.account, role: "admin" });
    const code = await targeted(creator, c.id, groupId);

    // Creator is not a community admin, so B3 makes the joiner pending in the community.
    // Use a community-admin-created targeted link to produce a pending group row instead.
    const adminCode = await targeted(owner, c.id, groupId);
    const joined = await redeem(joiner, adminCode);
    expect(joined.statusCode).toBe(200);
    expect(joined.json()).toMatchObject({ status: "member", targetGroup: "pending" });
    expect(await pending(groupId, joiner.account)).toHaveLength(1);

    expect((await call(stranger, "DELETE", `/v1/servers/${c.id}/invites/${adminCode}`)).statusCode).toBe(403);
    expect((await call(owner, "DELETE", `/v1/servers/${c.id}/invites/${adminCode}`)).statusCode).toBe(204);
    expect(await pending(groupId, joiner.account)).toHaveLength(0);

    expect((await call(creator, "DELETE", `/v1/servers/${c.id}/invites/${code}`)).statusCode).toBe(204);
    const [row] = await ctx.db.select().from(invites).where(eq(invites.code, code));
    expect(row?.revokedAt).not.toBeNull();
  });

  it("C3: revocation is rechecked after the community lock", async () => {
    const owner = await createUser();
    const existing = await createUser();
    const c = await createCommunity(owner);
    await joinCommunity(existing, owner, c.id);
    const code = await targeted(owner, c.id, c.generalConversationId!);
    const holder = await ctx.sql.reserve();
    try {
      await holder`BEGIN`;
      await holder`SELECT id FROM servers WHERE id = ${c.id} FOR UPDATE`;
      const pendingRedeem = redeem(existing, code);
      await new Promise((r) => setTimeout(r, 200));
      await holder`UPDATE invites SET revoked_at = now() WHERE code = ${code}`;
      await holder`COMMIT`;
      const res = await pendingRedeem;
      expect(res.statusCode).toBe(410);
    } finally {
      holder.release();
    }
    expect(await pending(c.generalConversationId!, existing.account)).toHaveLength(0);
  });

  it("C4: deleting the target conversation deletes its targeted invites", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "C4");
    await attach(owner, c.id, groupId);
    const code = await targeted(owner, c.id, groupId);
    await ctx.sql`DELETE FROM acl WHERE conversation_id = ${groupId}`;
    await ctx.sql`DELETE FROM conversations WHERE id = ${groupId}`;
    const rows = await ctx.db.select().from(invites).where(eq(invites.code, code));
    expect(rows).toHaveLength(0);
  });

  it("C6: creating an invite for a missing community returns 403, not 500", async () => {
    const owner = await createUser();
    const res = await call(owner, "POST", "/v1/servers/missing-community/invites", {});
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: "FORBIDDEN", message: "access denied to community" } });
  });
});
