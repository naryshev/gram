import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";
import { acl, conversationPendingMembers, invites } from "../src/db/schema.js";

describe("Targeted community invite links (group share)", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 860000;

  async function createUser() {
    acctSeq += 1;
    const account = "0.0." + acctSeq;
    const device = generateDevice();
    const tokens = await issueAccess(ctx, account, device);
    return { account, auth: { authorization: "Bearer " + tokens.access } };
  }
  type User = Awaited<ReturnType<typeof createUser>>;

  async function call(user: User, method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      headers: user.auth,
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  async function createCommunity(owner: User, name = "Share Community") {
    const res = await call(owner, "POST", "/v1/servers", { name });
    expect(res.statusCode).toBe(200);
    return res.json() as Server;
  }

  async function createGroup(owner: User, name: string) {
    const res = await call(owner, "POST", "/v1/groups", { members: [owner.account], name });
    expect(res.statusCode).toBe(200);
    return (res.json() as { conversationId: string }).conversationId;
  }

  async function attach(owner: User, serverId: string, conversationId: string) {
    const res = await call(owner, "POST", `/v1/servers/${serverId}/groups/${conversationId}`);
    expect(res.statusCode).toBe(204);
  }

  async function joinCommunity(user: User, admin: User, serverId: string) {
    const inv = await call(admin, "POST", `/v1/servers/${serverId}/invites`);
    expect(inv.statusCode).toBe(200);
    const res = await call(user, "POST", `/v1/invites/${(inv.json() as { code: string }).code}/join`);
    expect(res.statusCode).toBe(200);
  }

  function createTargeted(user: User, serverId: string, targetConversationId: string, extra: Record<string, unknown> = {}) {
    return call(user, "POST", `/v1/servers/${serverId}/invites`, { targetConversationId, ...extra });
  }

  async function pendingRow(conversationId: string, account: string) {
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
    const rows = await ctx.sql<{ status: string }[]>`
      SELECT status FROM server_members WHERE server_id = ${serverId} AND account = ${account}
    `;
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

  it("creates a targeted invite with the usual defaults and echoes the target", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const res = await createTargeted(owner, c.id, c.generalConversationId!);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { code: string; expires: string; targetConversationId: string };
    expect(body.targetConversationId).toBe(c.generalConversationId);
    const ttl = new Date(body.expires).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);
    const [row] = await ctx.db.select().from(invites).where(eq(invites.code, body.code));
    expect(row?.maxUses).toBe(25);
    expect(row?.autoApprove).toBe(true);
    expect(row?.targetConversationId).toBe(c.generalConversationId);

    const tooLong = await createTargeted(owner, c.id, c.generalConversationId!, { ttlSeconds: 8 * 24 * 60 * 60 });
    expect(tooLong.statusCode).toBe(400);
    const tooMany = await createTargeted(owner, c.id, c.generalConversationId!, { maxUses: 101 });
    expect(tooMany.statusCode).toBe(400);
  });

  it("rejects a foreign group, Announcements, a DM, and an unknown id with identical 403s", async () => {
    const owner = await createUser();
    const other = await createUser();
    const c = await createCommunity(owner);
    const otherCommunity = await createCommunity(other, "Other");
    const foreign = await createGroup(other, "Foreign");
    const dm = await call(owner, "POST", "/v1/dms", { peer: other.account });
    expect(dm.statusCode).toBe(200);

    const baseline = await createTargeted(owner, c.id, "does-not-exist");
    expect(baseline.statusCode).toBe(403);
    const cases = [
      await createTargeted(owner, c.id, foreign),
      await createTargeted(owner, c.id, otherCommunity.generalConversationId!),
      await createTargeted(owner, c.id, c.announcementsConversationId!),
    ];
    const dmId =
      (dm.json() as { conversationId?: string; id?: string }).conversationId ??
      (dm.json() as { id?: string }).id;
    expect(dmId).toBeTruthy();
    cases.push(await createTargeted(owner, c.id, dmId!));
    for (const res of cases) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual(baseline.json());
    }
  });

  it("rejects a creator without add rights, and non-members get the same 403", async () => {
    const owner = await createUser();
    const member = await createUser();
    const outsider = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "Trail Runners");
    await attach(owner, c.id, groupId);
    await joinCommunity(member, owner, c.id);

    const deniedMember = await createTargeted(member, c.id, groupId);
    expect(deniedMember.statusCode).toBe(403);
    const deniedOutsider = await createTargeted(outsider, c.id, groupId);
    expect(deniedOutsider.statusCode).toBe(403);
    expect(deniedOutsider.json()).toEqual(deniedMember.json());
    const outsiderUnknown = await createTargeted(outsider, c.id, "does-not-exist");
    expect(outsiderUnknown.json()).toEqual(deniedMember.json());

    // A group admin (not only the owner) may create a targeted link.
    await ctx.db
      .insert(acl)
      .values({ conversationId: groupId, account: member.account, role: "admin" })
      .onConflictDoUpdate({ target: [acl.conversationId, acl.account], set: { role: "admin" } });
    const allowed = await createTargeted(member, c.id, groupId);
    expect(allowed.statusCode).toBe(200);
  });

  it("redeem joins the community and queues the joiner for the target group", async () => {
    const owner = await createUser();
    const joiner = await createUser();
    const existing = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "Trail Runners");
    await attach(owner, c.id, groupId);
    const created = await createTargeted(owner, c.id, groupId);
    expect(created.statusCode).toBe(200);
    const code = (created.json() as { code: string }).code;

    const res = await call(joiner, "POST", `/v1/invites/${code}/join`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      serverId: c.id,
      status: "member",
      targetConversationId: groupId,
      targetGroup: "pending",
    });
    expect(await communityStatus(c.id, joiner.account)).toBe("member");
    const pending = await pendingRow(groupId, joiner.account);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.invitedBy).toBe(owner.account);
    const direct = await ctx.db
      .select()
      .from(acl)
      .where(and(eq(acl.conversationId, groupId), eq(acl.account, joiner.account)));
    expect(direct).toHaveLength(0);

    // An existing community member still gets added to the target group.
    await joinCommunity(existing, owner, c.id);
    const again = await call(existing, "POST", `/v1/invites/${code}/redeem`);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: "member", targetGroup: "pending" });
    expect(await pendingRow(groupId, existing.account)).toHaveLength(1);
  });

  it("still joins the community but skips a target detached after the link was created", async () => {
    const owner = await createUser();
    const joiner = await createUser();
    const c = await createCommunity(owner);
    const groupId = await createGroup(owner, "Detach me");
    await attach(owner, c.id, groupId);
    const created = await createTargeted(owner, c.id, groupId);
    const code = (created.json() as { code: string }).code;
    const detached = await call(owner, "DELETE", `/v1/servers/${c.id}/groups/${groupId}`);
    expect(detached.statusCode).toBe(204);

    const res = await call(joiner, "POST", `/v1/invites/${code}/join`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ serverId: c.id, status: "member", targetGroup: "skipped" });
    expect(await communityStatus(c.id, joiner.account)).toBe("member");
    expect(await pendingRow(groupId, joiner.account)).toHaveLength(0);
  });

  it("rejects revoked and expired targeted links", async () => {
    const owner = await createUser();
    const a = await createUser();
    const b = await createUser();
    const c = await createCommunity(owner);
    const groupId = c.generalConversationId!;

    const revoked = await createTargeted(owner, c.id, groupId);
    const revokedCode = (revoked.json() as { code: string }).code;
    const revokeRes = await call(owner, "DELETE", `/v1/servers/${c.id}/invites/${revokedCode}`);
    expect(revokeRes.statusCode).toBe(204);
    const revokedJoin = await call(a, "POST", `/v1/invites/${revokedCode}/join`);
    expect(revokedJoin.statusCode).toBe(410);
    expect(await pendingRow(groupId, a.account)).toHaveLength(0);

    const expired = await createTargeted(owner, c.id, groupId);
    const expiredCode = (expired.json() as { code: string }).code;
    await ctx.db
      .update(invites)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invites.code, expiredCode));
    const expiredJoin = await call(b, "POST", `/v1/invites/${expiredCode}/join`);
    expect(expiredJoin.statusCode).toBe(410);
    expect(await communityStatus(c.id, b.account)).toBe(null);
    expect(await pendingRow(groupId, b.account)).toHaveLength(0);
  });

  it("does not queue the group while community approval is pending", async () => {
    const owner = await createUser();
    const joiner = await createUser();
    const c = await createCommunity(owner);
    const created = await createTargeted(owner, c.id, c.generalConversationId!, { autoApprove: false });
    expect(created.statusCode).toBe(200);
    const res = await call(joiner, "POST", `/v1/invites/${(created.json() as { code: string }).code}/join`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "pending", targetGroup: "skipped" });
    expect(await pendingRow(c.generalConversationId!, joiner.account)).toHaveLength(0);
  });
});
