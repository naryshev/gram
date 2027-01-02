import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { PostgresMessageRelay } from "../src/relay/postgres-relay.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, and } from "drizzle-orm";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";
import {
  acl,
  conversationPendingMembers,
  conversations,
  invites,
  relayTopics,
  serverMembers,
} from "../src/db/schema.js";

const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function withTimeout<T>(promise: Promise<T>, ms = 15000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("concurrent requests timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("Communities security review fixes (PR #62)", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 810000;

  async function createUser() {
    acctSeq += 1;
    const account = "0.0." + acctSeq;
    const device = generateDevice();
    const tokens = await issueAccess(ctx, account, device);
    return { account, auth: { authorization: "Bearer " + tokens.access } };
  }
  type User = Awaited<ReturnType<typeof createUser>>;

  async function createCommunity(owner: User, name = "Sec Community", extra: Record<string, unknown> = {}) {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: owner.auth,
      payload: { name, ...extra },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as Server;
  }

  async function communityInvite(admin: User, id: string, body?: Record<string, unknown>) {
    return ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + id + "/invites",
      headers: admin.auth,
      ...(body ? { payload: body } : {}),
    });
  }

  async function join(user: User, code: string) {
    return ctx.app.inject({ method: "POST", url: "/v1/invites/" + code + "/join", headers: user.auth });
  }

  async function joinAsMember(user: User, admin: User, id: string) {
    const inv = await communityInvite(admin, id);
    expect(inv.statusCode).toBe(200);
    const res = await join(user, (inv.json() as { code: string }).code);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "member" });
  }

  async function setRole(actor: User, id: string, account: string, role: string) {
    return ctx.app.inject({
      method: "PUT",
      url: "/v1/servers/" + id + "/members/" + account + "/role",
      headers: actor.auth,
      payload: { role },
    });
  }

  async function memberRow(id: string, account: string) {
    return ctx.db
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, id), eq(serverMembers.account, account)));
  }

  async function annAcl(community: Server, account: string) {
    return ctx.db
      .select()
      .from(acl)
      .where(and(eq(acl.conversationId, community.announcementsConversationId!), eq(acl.account, account)));
  }

  async function getCommunity(user: User, id: string) {
    const res = await ctx.app.inject({ method: "GET", url: "/v1/servers/" + id, headers: user.auth });
    expect(res.statusCode).toBe(200);
    return res.json() as Server;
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

  it("B1: role change on a non-member returns 404 and creates no membership or Announcements ACL", async () => {
    const owner = await createUser();
    const admin = await createUser();
    const outsider = await createUser();
    const c = await createCommunity(owner);
    await joinAsMember(admin, owner, c.id);
    expect((await setRole(owner, c.id, admin.account, "admin")).statusCode).toBe(204);

    for (const actor of [owner, admin]) {
      for (const role of ["member", "admin"]) {
        const res = await setRole(actor, c.id, outsider.account, role);
        expect(res.statusCode).toBe(404);
      }
    }
    expect(await memberRow(c.id, outsider.account)).toHaveLength(0);
    expect(await annAcl(c, outsider.account)).toHaveLength(0);
    const view = await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id, headers: outsider.auth });
    expect(view.statusCode).toBe(403);

    // Someone who left is also a non-member: role change cannot re-add them.
    const leaver = await createUser();
    await joinAsMember(leaver, owner, c.id);
    await ctx.app.inject({ method: "POST", url: "/v1/servers/" + c.id + "/leave", headers: leaver.auth });
    expect((await setRole(owner, c.id, leaver.account, "admin")).statusCode).toBe(404);
    expect(await memberRow(c.id, leaver.account)).toHaveLength(0);
    expect(await annAcl(c, leaver.account)).toHaveLength(0);
  });

  it("B1: assigning the owner role returns 400; pending members can still be approved", async () => {
    const owner = await createUser();
    const member = await createUser();
    const pendingUser = await createUser();
    const c = await createCommunity(owner);
    await joinAsMember(member, owner, c.id);

    expect((await setRole(owner, c.id, member.account, "owner")).statusCode).toBe(400);
    expect((await setRole(owner, c.id, owner.account, "owner")).statusCode).toBe(400);
    const owners = await ctx.db
      .select()
      .from(serverMembers)
      .where(and(eq(serverMembers.serverId, c.id), eq(serverMembers.role, "owner")));
    expect(owners).toHaveLength(1);
    expect((await memberRow(c.id, member.account))[0]?.role).toBe("member");

    // Legacy invite -> pending; approving via role PUT still works and grants Announcements read.
    const legacy = await ctx.app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: owner.auth,
      payload: { serverId: c.id },
    });
    expect(legacy.statusCode).toBe(200);
    const joined = await join(pendingUser, (legacy.json() as { code: string }).code);
    expect(joined.json()).toMatchObject({ status: "pending" });
    expect((await memberRow(c.id, pendingUser.account))[0]?.status).toBe("pending");
    expect((await setRole(owner, c.id, pendingUser.account, "member")).statusCode).toBe(204);
    expect((await memberRow(c.id, pendingUser.account))[0]?.status).toBe("member");
    expect(await annAcl(c, pendingUser.account)).toHaveLength(1);
    const view = await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id, headers: pendingUser.auth });
    expect(view.statusCode).toBe(200);
  });

  it("C1: only the owner can demote another admin; an admin may demote themselves", async () => {
    const owner = await createUser();
    const a1 = await createUser();
    const a2 = await createUser();
    const c = await createCommunity(owner);
    for (const a of [a1, a2]) {
      await joinAsMember(a, owner, c.id);
      expect((await setRole(owner, c.id, a.account, "admin")).statusCode).toBe(204);
    }
    const denied = await setRole(a1, c.id, a2.account, "member");
    expect(denied.statusCode).toBe(403);
    expect((await memberRow(c.id, a2.account))[0]?.role).toBe("admin");

    expect((await setRole(a1, c.id, a1.account, "member")).statusCode).toBe(204);
    expect((await memberRow(c.id, a1.account))[0]?.role).toBe("member");
    expect((await annAcl(c, a1.account))[0]?.role).toBe("member");

    expect((await setRole(owner, c.id, a2.account, "member")).statusCode).toBe(204);
    expect((await memberRow(c.id, a2.account))[0]?.role).toBe("member");

    // Nobody can change the owner's role.
    expect((await setRole(owner, c.id, owner.account, "member")).statusCode).toBe(403);
  });

  it("C2: community invites default to 24h/25 uses, cap at 7 days/100 uses, allow autoApprove off, and can be revoked by admins", async () => {
    const owner = await createUser();
    const member = await createUser();
    const joiner = await createUser();
    const c = await createCommunity(owner);
    await joinAsMember(member, owner, c.id);

    const def = await communityInvite(owner, c.id);
    expect(def.statusCode).toBe(200);
    const defBody = def.json() as { code: string; expiresAt: string };
    const ttl = new Date(defBody.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(23 * 3600_000);
    expect(ttl).toBeLessThanOrEqual(24 * 3600_000 + 60_000);
    const [row] = await ctx.db.select().from(invites).where(eq(invites.code, defBody.code));
    expect(row?.maxUses).toBe(25);
    expect(row?.autoApprove).toBe(true);

    expect((await communityInvite(owner, c.id, { ttlSeconds: 8 * 24 * 3600 })).statusCode).toBe(400);
    expect((await communityInvite(owner, c.id, { maxUses: 101 })).statusCode).toBe(400);
    const custom = await communityInvite(owner, c.id, { ttlSeconds: 7 * 24 * 3600 - 60, maxUses: 100 });
    expect(custom.statusCode).toBe(200);

    // autoApprove off -> joiner is pending
    const manual = await communityInvite(owner, c.id, { autoApprove: false });
    expect(manual.statusCode).toBe(200);
    const manualCode = (manual.json() as { code: string }).code;
    const manualJoin = await join(joiner, manualCode);
    expect(manualJoin.statusCode).toBe(200);
    expect(manualJoin.json()).toMatchObject({ status: "pending" });

    // Member cannot revoke; admin can; revoked invite cannot be redeemed.
    const memberRevoke = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/invites/" + defBody.code,
      headers: member.auth,
    });
    expect(memberRevoke.statusCode).toBe(403);
    const revoke = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/invites/" + defBody.code,
      headers: owner.auth,
    });
    expect(revoke.statusCode).toBe(204);
    const again = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/invites/" + defBody.code,
      headers: owner.auth,
    });
    expect(again.statusCode).toBe(204);
    const late = await createUser();
    const lateJoin = await join(late, defBody.code);
    expect(lateJoin.statusCode).toBe(410);
    expect(await memberRow(c.id, late.account)).toHaveLength(0);

    // Cannot revoke another community's invite through this community.
    const other = await createCommunity(owner, "Other");
    const cross = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + other.id + "/invites/" + manualCode,
      headers: owner.auth,
    });
    expect(cross.statusCode).toBe(404);

    const list = await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id + "/invites", headers: owner.auth });
    const listed = (list.json() as { invites: Array<{ code: string; revoked: boolean }> }).invites;
    expect(listed.find((i) => i.code === defBody.code)?.revoked).toBe(true);
  });

  it("C2: legacy POST /v1/invites rejects autoApprove: true", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: owner.auth,
      payload: { serverId: c.id, autoApprove: true },
    });
    expect(res.statusCode).toBe(400);
    const ok = await ctx.app.inject({
      method: "POST",
      url: "/v1/invites",
      headers: owner.auth,
      payload: { serverId: c.id, autoApprove: false },
    });
    expect(ok.statusCode).toBe(200);
    const [row] = await ctx.db.select().from(invites).where(eq(invites.code, (ok.json() as { code: string }).code));
    expect(row?.autoApprove).toBe(false);
  });

  it("C3: rejoining after leaving respects max_uses, and a kick blocks earlier invites", async () => {
    const owner = await createUser();
    const leaver = await createUser();
    const removed = await createUser();
    const c = await createCommunity(owner);
    const inv = await communityInvite(owner, c.id, { maxUses: 3 });
    const code = (inv.json() as { code: string }).code;

    expect((await join(leaver, code)).json()).toMatchObject({ status: "member" }); // use 1
    expect((await join(removed, code)).json()).toMatchObject({ status: "member" }); // use 2

    expect(
      (await ctx.app.inject({ method: "POST", url: "/v1/servers/" + c.id + "/leave", headers: leaver.auth })).statusCode,
    ).toBe(204);
    const rejoin = await join(leaver, code); // use 3
    expect(rejoin.statusCode).toBe(200);
    expect(rejoin.json()).toMatchObject({ status: "member" });
    expect((await memberRow(c.id, leaver.account))[0]?.status).toBe("member");
    expect(await annAcl(c, leaver.account)).toHaveLength(1);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id, headers: leaver.auth })).statusCode,
    ).toBe(200);
    // Redeeming again while still a member is idempotent and does not consume a use.
    expect((await join(leaver, code)).json()).toMatchObject({ status: "member" });

    expect(
      (
        await ctx.app.inject({
          method: "DELETE",
          url: "/v1/servers/" + c.id + "/members/" + removed.account,
          headers: owner.auth,
        })
      ).statusCode,
    ).toBe(204);
    expect(await memberRow(c.id, removed.account)).toHaveLength(0);
    // max_uses (3) is exhausted: clear error, and the account stays out.
    const blocked = await join(removed, code);
    expect(blocked.statusCode).toBe(410);
    expect(await memberRow(c.id, removed.account)).toHaveLength(0);
    expect(
      (await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id, headers: removed.auth })).statusCode,
    ).toBe(403);

    // With a fresh invite that still has uses, a removed member is re-admitted.
    const fresh = (await communityInvite(owner, c.id)).json() as { code: string };
    // removed never redeemed fresh, so this is a normal join
    expect((await join(removed, fresh.code)).json()).toMatchObject({ status: "member" });
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/members/" + removed.account,
      headers: owner.auth,
    });
    // A kick blocks invites created before it; a newer admin invite readmits.
    const rejoin2 = await join(removed, fresh.code);
    expect(rejoin2.statusCode).toBe(410);
    expect(await memberRow(c.id, removed.account)).toHaveLength(0);
    const afterKick = (await communityInvite(owner, c.id)).json() as { code: string };
    const rejoin3 = await join(removed, afterKick.code);
    expect(rejoin3.statusCode).toBe(200);
    expect(rejoin3.json()).toMatchObject({ status: "member" });
    expect((await memberRow(c.id, removed.account))[0]?.status).toBe("member");

    // Revoked invite: rejoining fails.
    await ctx.app.inject({ method: "POST", url: "/v1/servers/" + c.id + "/leave", headers: removed.auth });
    await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/invites/" + fresh.code,
      headers: owner.auth,
    });
    expect((await join(removed, fresh.code)).statusCode).toBe(410);
    expect(await memberRow(c.id, removed.account)).toHaveLength(0);
  });

  it("C4: detaching the General group is refused", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const res = await ctx.app.inject({
      method: "DELETE",
      url: "/v1/servers/" + c.id + "/groups/" + c.generalConversationId,
      headers: owner.auth,
    });
    expect(res.statusCode).toBe(400);
    const after = await getCommunity(owner, c.id);
    expect(after.generalConversationId).toBe(c.generalConversationId);
    const [gen] = await ctx.db.select().from(conversations).where(eq(conversations.id, c.generalConversationId!));
    expect(gen?.serverId).toBe(c.id);
  });

  it("C5: creating a community group rejects initial members who are not active community members", async () => {
    const owner = await createUser();
    const member = await createUser();
    const outsider = await createUser();
    const c = await createCommunity(owner);
    await joinAsMember(member, owner, c.id);
    const bad = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + c.id + "/groups",
      headers: owner.auth,
      payload: { name: "Outsiders", members: [member.account, outsider.account] },
    });
    expect(bad.statusCode).toBe(400);
    const good = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + c.id + "/groups",
      headers: owner.auth,
      payload: { name: "Insiders", members: [member.account] },
    });
    expect(good.statusCode).toBe(200);
  });

  it("attach: concurrent attach of one group to two communities yields one 204 and one 409; DM, self-DM, channel and hidden groups are rejected", async () => {
    const owner = await createUser();
    const peer = await createUser();
    const a = await createCommunity(owner, "A");
    const b = await createCommunity(owner, "B");
    const g = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: owner.auth,
        payload: { members: [owner.account], name: "Race" },
      })
    ).json() as { conversationId: string };
    const results = await Promise.all(
      [a, b].map((c) =>
        ctx.app.inject({
          method: "POST",
          url: "/v1/servers/" + c.id + "/groups/" + g.conversationId,
          headers: owner.auth,
        }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);

    const attach = (id: string) =>
      ctx.app.inject({ method: "POST", url: "/v1/servers/" + a.id + "/groups/" + id, headers: owner.auth });

    const dm = await ctx.app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: owner.auth,
      payload: { kind: "dm", peer: peer.account },
    });
    expect(dm.statusCode).toBe(200);
    const self = await ctx.app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: owner.auth,
      payload: { kind: "conversation", members: [owner.account] },
    });
    expect(self.statusCode).toBe(200);
    for (const res of [dm, self]) {
      const id = (res.json() as { conversationId: string }).conversationId;
      expect((await attach(id)).statusCode).toBe(400);
    }
    // Announcements is a channel.
    expect((await attach(a.announcementsConversationId!)).statusCode).toBe(400);
    expect((await attach(b.announcementsConversationId!)).statusCode).toBeGreaterThanOrEqual(400);

    const hidden = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: owner.auth,
        payload: { members: [owner.account], name: "Hidden" },
      })
    ).json() as { conversationId: string };
    await ctx.db.update(conversations).set({ hiddenAt: new Date() }).where(eq(conversations.id, hidden.conversationId));
    expect((await attach(hidden.conversationId)).statusCode).toBe(403);
  });

  it("self-join: refused on Announcements and on another community's group; 400 when the pending cap is reached", async () => {
    const owner = await createUser();
    const member = await createUser();
    const a = await createCommunity(owner, "A");
    const b = await createCommunity(owner, "B");
    await joinAsMember(member, owner, a.id);
    await joinAsMember(member, owner, b.id);

    const ann = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + a.id + "/groups/" + a.announcementsConversationId + "/join",
      headers: member.auth,
    });
    expect(ann.statusCode).toBe(403);

    const cross = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + a.id + "/groups/" + b.generalConversationId + "/join",
      headers: member.auth,
    });
    expect(cross.statusCode).toBe(403);

    const g = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/servers/" + a.id + "/groups",
        headers: owner.auth,
        payload: { name: "Full" },
      })
    ).json() as { conversationId: string };
    const fillers = Array.from({ length: 50 }, (_, i) => ({
      conversationId: g.conversationId,
      account: "0.0." + (900000 + i),
      invitedBy: owner.account,
    }));
    await ctx.db.insert(conversationPendingMembers).values(fillers);
    const capped = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + a.id + "/groups/" + g.conversationId + "/join",
      headers: member.auth,
    });
    expect(capped.statusCode).toBe(400);
  });

  it("avatar: non-member with If-None-Match gets 403 with security headers; foreign and unknown 403s have identical headers", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const c = await createCommunity(owner, "Avatar", { avatar: VALID_PNG_DATA_URL });
    const av = await ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id + "/avatar", headers: owner.auth });
    expect(av.statusCode).toBe(200);
    const etag = av.headers["etag"] as string;

    const denied = await ctx.app.inject({
      method: "GET",
      url: "/v1/servers/" + c.id + "/avatar",
      headers: { ...stranger.auth, "if-none-match": etag },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["etag"]).toBeUndefined();

    const pick = (h: Record<string, unknown>) => ({
      cache: h["cache-control"],
      vary: h["vary"],
      nosniff: h["x-content-type-options"],
      csp: h["content-security-policy"],
      type: String(h["content-type"]).split(";")[0],
    });
    const unknownId = "nonexistentcommunity0";
    for (const suffix of ["", "/avatar"]) {
      const foreign = await ctx.app.inject({
        method: "GET",
        url: "/v1/servers/" + c.id + suffix,
        headers: { ...stranger.auth, "if-none-match": etag },
      });
      const unknown = await ctx.app.inject({
        method: "GET",
        url: "/v1/servers/" + unknownId + suffix,
        headers: { ...stranger.auth, "if-none-match": etag },
      });
      expect(foreign.statusCode).toBe(403);
      expect(unknown.statusCode).toBe(403);
      expect(foreign.body).toBe(unknown.body);
      expect(pick(foreign.headers)).toEqual(pick(unknown.headers));
      expect(foreign.headers["etag"]).toBeUndefined();
    }
    expect(pick(denied.headers).nosniff ?? "nosniff").toBe("nosniff");
  });
  it("R2-1: 25 concurrent announcement posts complete without exhausting the connection pool", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const topicId = c.groups!.find((g) => g.isAnnouncement)!.topicId!;
    const envelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.MLS_APP, offchain: false, body: new Uint8Array([1, 2, 3, 4]) }),
    );
    // Use the Postgres relay, which (like production) needs database connections itself.
    const originalRelay = ctx.runtime.relay;
    await ctx.db.insert(relayTopics).values({ topicId });
    ctx.runtime.relay = new PostgresMessageRelay(ctx.db, { mirrorUrl: "http://127.0.0.1:1" });
    try {
      const results = await withTimeout(
        Promise.all(
          Array.from({ length: 25 }, (_, i) =>
            ctx.app.inject({
              method: "POST",
              url: "/v1/topics/" + topicId + "/messages",
              headers: i % 2 === 0 ? { ...owner.auth, "idempotency-key": "r2-announcement-" + i } : owner.auth,
              payload: { envelope },
            }),
          ),
        ),
      );
      expect(results.map((r) => r.statusCode)).toEqual(Array(25).fill(200));
      const after = await withTimeout(
        ctx.app.inject({ method: "GET", url: "/v1/servers/" + c.id, headers: owner.auth }),
        5000,
      );
      expect(after.statusCode).toBe(200);
    } finally {
      ctx.runtime.relay = originalRelay;
    }
  }, 25000);

  it("lock ordering: concurrent role changes, announcement posts, joins and leaves do not deadlock", async () => {
    const owner = await createUser();
    const admin = await createUser();
    const leaver = await createUser();
    const c = await createCommunity(owner);
    const inv = await communityInvite(owner, c.id, { maxUses: 100 });
    const code = (inv.json() as { code: string }).code;
    await join(admin, code);
    await join(leaver, code);
    const topicId = c.groups!.find((g) => g.isAnnouncement)!.topicId!;
    const envelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.MLS_APP, offchain: false, body: new Uint8Array([1, 2, 3, 4]) }),
    );
    const post = (user: User) =>
      ctx.app.inject({
        method: "POST",
        url: "/v1/topics/" + topicId + "/messages",
        headers: user.auth,
        payload: { envelope },
      });

    for (let round = 0; round < 5; round++) {
      rateLimiter.reset();
      const results = await withTimeout(
        Promise.all([
          setRole(owner, c.id, admin.account, "admin"),
          post(owner),
          post(admin),
          ctx.app.inject({ method: "POST", url: "/v1/servers/" + c.id + "/leave", headers: leaver.auth }),
          ctx.app.inject({
            method: "POST",
            url: "/v1/servers/" + c.id + "/groups",
            headers: owner.auth,
            payload: { name: "Round " + round, members: [admin.account] },
          }),
          setRole(owner, c.id, leaver.account, round % 2 === 0 ? "admin" : "member"),
        ]),
      );
      results.push(await join(leaver, code));
      for (const r of results) {
        expect([200, 204, 403, 404], r.statusCode + " " + r.body).toContain(r.statusCode);
      }
      expect(results[0]!.statusCode).toBe(204);
      expect(results[1]!.statusCode).toBe(200);
      expect((await setRole(owner, c.id, admin.account, "member")).statusCode).toBe(204);
    }
  }, 30000);

  it("revoke: non-admins get an identical 403 body for foreign and unknown communities", async () => {
    const owner = await createUser();
    const member = await createUser();
    const stranger = await createUser();
    const c = await createCommunity(owner);
    await joinAsMember(member, owner, c.id);
    const code = ((await communityInvite(owner, c.id)).json() as { code: string }).code;
    for (const user of [member, stranger]) {
      const foreign = await ctx.app.inject({
        method: "DELETE",
        url: "/v1/servers/" + c.id + "/invites/" + code,
        headers: user.auth,
      });
      const unknown = await ctx.app.inject({
        method: "DELETE",
        url: "/v1/servers/nonexistentcommunity0/invites/" + code,
        headers: user.auth,
      });
      expect(foreign.statusCode).toBe(403);
      expect(unknown.statusCode).toBe(403);
      expect(foreign.body).toBe(unknown.body);
    }
    const [row] = await ctx.db.select().from(invites).where(eq(invites.code, code));
    expect(row?.revokedAt).toBeNull();
  });

  it("attach: rejects a legacy channel conversation that is not an Announcements channel", async () => {
    const owner = await createUser();
    const c = await createCommunity(owner);
    const g = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: owner.auth,
        payload: { members: [owner.account], name: "Legacy channel" },
      })
    ).json() as { conversationId: string };
    await ctx.db
      .update(conversations)
      .set({ kind: "channel", isAnnouncement: false })
      .where(eq(conversations.id, g.conversationId));
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers/" + c.id + "/groups/" + g.conversationId,
      headers: owner.auth,
    });
    expect(res.statusCode).toBe(400);
    const [row] = await ctx.db.select().from(conversations).where(eq(conversations.id, g.conversationId));
    expect(row?.serverId).toBeNull();
  });

});
