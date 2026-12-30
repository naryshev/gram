import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import type { Server } from "@gram/api-client";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";

// Valid 1x1 transparent PNG (67 bytes)
const VALID_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function makeAppEnvelope(): string {
  const bytes = encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.MLS_APP,
    offchain: false,
    body: new Uint8Array([1, 2, 3, 4]),
  });
  return encodeBase64Url(bytes);
}

describe("Communities API & Authz Isolation", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let acctSeq = 700000;

  async function createUser() {
    acctSeq += 1;
    const account = `0.0.${acctSeq}`;
    const device = generateDevice();
    const tokens = await issueAccess(ctx, account, device);
    return { account, device, tokens };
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

  it("creates a community atomically with Announcements (admin-only) and General group", async () => {
    const owner = await createUser();
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: {
        name: "  Hiking​ Club  ",
        description: "Weekend trails and announcements.",
        icon: "🏔️",
        avatar: VALID_PNG_DATA_URL,
      },
    });
    expect(res.statusCode).toBe(200);
    const community = res.json() as Server;
    expect(community.name).toBe("Hiking Club");
    expect(community.description).toBe("Weekend trails and announcements.");
    expect(community.icon).toBe("🏔️");
    expect(community.avatarHash).toMatch(/^[0-9a-f]{16}$/);
    expect(community.role).toBe("owner");
    expect(community.memberCount).toBe(1);
    expect(community.announcementsConversationId).toBeTruthy();
    expect(community.generalConversationId).toBeTruthy();
    expect(community.groups).toHaveLength(2);

    const ann = community.groups!.find((g) => g.isAnnouncement)!;
    const gen = community.groups!.find((g) => !g.isAnnouncement)!;
    expect(ann.name).toBe("Announcements");
    expect(ann.isMember).toBe(true);
    expect(ann.topicId).toBeTruthy();
    expect(gen.name).toBe("General");
    expect(gen.isMember).toBe(true);
    expect(gen.topicId).toBeTruthy();

    // Listed in GET /v1/servers
    const listRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = (listRes.json() as { servers: Server[] }).servers;
    expect(listed.some((s) => s.id === community.id)).toBe(true);

    // Avatar endpoint returns data URL + ETag + 304 on If-None-Match
    const avRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/servers/${community.id}/avatar`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(avRes.statusCode).toBe(200);
    expect(avRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(avRes.headers["cache-control"]).toBe("private, no-store");
    const etag = avRes.headers["etag"] as string;
    expect(etag).toBeTruthy();
    expect((avRes.json() as { avatar: string }).avatar).toBe(VALID_PNG_DATA_URL);

    const cachedRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/servers/${community.id}/avatar`,
      headers: {
        authorization: `Bearer ${owner.tokens.access}`,
        "if-none-match": etag,
      },
    });
    expect(cachedRes.statusCode).toBe(304);

    // Rejects invalid avatar (SVG)
    const badAvatar = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: {
        name: "Bad Avatar",
        avatar: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      },
    });
    expect(badAvatar.statusCode).toBe(400);
  });

  it("enforces Announcements posting for owners/admins only and revokes on demotion or leave", async () => {
    const owner = await createUser();
    const member = await createUser();

    const created = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { name: "Town Hall" },
    });
    const community = created.json() as Server;
    const annTopicId = community.groups!.find((g) => g.isAnnouncement)!.topicId!;

    // Owner can post to Announcements
    const ownerPost = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { envelope: makeAppEnvelope() },
    });
    expect(ownerPost.statusCode).toBe(200);

    // Create community invite and join as plain member
    const invRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${community.id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(invRes.statusCode).toBe(200);
    const code = (invRes.json() as { code: string }).code;

    const joinRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/invites/${code}/join`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(joinRes.statusCode).toBe(200);
    expect(joinRes.json()).toMatchObject({ serverId: community.id, status: "member" });

    // Plain member can READ Announcements
    const memberRead = await ctx.app.inject({
      method: "GET",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(memberRead.statusCode).toBe(200);

    // Plain member CANNOT POST to Announcements
    const memberPost = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
      payload: { envelope: makeAppEnvelope() },
    });
    expect(memberPost.statusCode).toBe(403);
    expect(memberPost.json()).toMatchObject({
      error: { code: "FORBIDDEN", message: "only community owners or admins can post announcements" },
    });

    // Promote member to admin -> CAN post to Announcements
    const promote = await ctx.app.inject({
      method: "PUT",
      url: `/v1/servers/${community.id}/members/${member.account}/role`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { role: "admin" },
    });
    expect(promote.statusCode).toBe(204);

    const adminPost = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
      payload: { envelope: makeAppEnvelope() },
    });
    expect(adminPost.statusCode).toBe(200);

    // Demote back to member -> CANNOT post again
    const demote = await ctx.app.inject({
      method: "PUT",
      url: `/v1/servers/${community.id}/members/${member.account}/role`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { role: "member" },
    });
    expect(demote.statusCode).toBe(204);

    const demotedPost = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
      payload: { envelope: makeAppEnvelope() },
    });
    expect(demotedPost.statusCode).toBe(403);

    // Member leaves -> cannot read or post to Announcements or see community
    const leaveRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${community.id}/leave`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(leaveRes.statusCode).toBe(204);

    const readAfterLeave = await ctx.app.inject({
      method: "GET",
      url: `/v1/topics/${annTopicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(readAfterLeave.statusCode).toBe(403);

    const getAfterLeave = await ctx.app.inject({
      method: "GET",
      url: `/v1/servers/${community.id}`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(getAfterLeave.statusCode).toBe(403);
  });

  it("supports attaching standalone groups, member group self-join via pending/complete, and cross-community isolation", async () => {
    const owner = await createUser();
    const member = await createUser();
    const stranger = await createUser();

    const commA = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/servers",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload: { name: "Community A" },
      })
    ).json() as Server;

    const commB = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/servers",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload: { name: "Community B" },
      })
    ).json() as Server;

    // Owner creates a standalone group
    const standalone = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload: { members: [owner.account], name: "Trail Runners" },
      })
    ).json() as { conversationId: string; topicId: string };

    // Stranger creates a standalone group
    const strangerGroup = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/groups",
        headers: { authorization: `Bearer ${stranger.tokens.access}` },
        payload: { members: [stranger.account], name: "Foreign Group" },
      })
    ).json() as { conversationId: string; topicId: string };

    // Owner CANNOT attach stranger's group (not group admin)
    const attachForeignGroup = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${commA.id}/groups/${strangerGroup.conversationId}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(attachForeignGroup.statusCode).toBe(403);

    // Owner attaches their own standalone group to Community A
    const attachOk = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${commA.id}/groups/${standalone.conversationId}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(attachOk.statusCode).toBe(204);

    // Cannot attach Community A's group to Community B (409 conflict)
    const attachCrossComm = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${commB.id}/groups/${standalone.conversationId}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(attachCrossComm.statusCode).toBe(409);

    // Member joins Community A via invite
    const invCode = (
      (
        await ctx.app.inject({
          method: "POST",
          url: `/v1/servers/${commA.id}/invites`,
          headers: { authorization: `Bearer ${owner.tokens.access}` },
        })
      ).json() as { code: string }
    ).code;
    await ctx.app.inject({
      method: "POST",
      url: `/v1/invites/${invCode}/join`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });

    // Member sees Trail Runners in Community A with isMember=false and topicId=null!
    const memberView = (
      await ctx.app.inject({
        method: "GET",
        url: `/v1/servers/${commA.id}`,
        headers: { authorization: `Bearer ${member.tokens.access}` },
      })
    ).json() as Server;
    const tr = memberView.groups!.find((g) => g.id === standalone.conversationId)!;
    expect(tr.isMember).toBe(false);
    expect(tr.topicId).toBeNull();
    expect(tr.isPending).toBe(false);

    // Being a community member does NOT grant topic access to a group they haven't joined
    const readGroupBlocked = await ctx.app.inject({
      method: "GET",
      url: `/v1/topics/${standalone.topicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(readGroupBlocked.statusCode).toBe(403);

    // Member self-joins Trail Runners -> queued in conversation_pending_members
    const joinGroupRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${commA.id}/groups/${standalone.conversationId}/join`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(joinGroupRes.statusCode).toBe(200);
    expect(joinGroupRes.json()).toMatchObject({ status: "pending" });

    // Owner completes the MLS add via #57 pending/complete
    const completeRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/conversations/${standalone.conversationId}/pending/complete`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { account: member.account },
    });
    expect(completeRes.statusCode).toBe(200);

    // Now member sees isMember=true and topicId, and can read the group topic
    const memberViewAfter = (
      await ctx.app.inject({
        method: "GET",
        url: `/v1/servers/${commA.id}`,
        headers: { authorization: `Bearer ${member.tokens.access}` },
      })
    ).json() as Server;
    const trAfter = memberViewAfter.groups!.find((g) => g.id === standalone.conversationId)!;
    expect(trAfter.isMember).toBe(true);
    expect(trAfter.topicId).toBe(standalone.topicId);

    const readGroupOk = await ctx.app.inject({
      method: "GET",
      url: `/v1/topics/${standalone.topicId}/messages`,
      headers: { authorization: `Bearer ${member.tokens.access}` },
    });
    expect(readGroupOk.statusCode).toBe(200);
  });

  it("returns identical 403 bodies for foreign and nonexistent communities and enforces owner-only delete", async () => {
    const owner = await createUser();
    const admin = await createUser();
    const stranger = await createUser();

    const comm = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/servers",
        headers: { authorization: `Bearer ${owner.tokens.access}` },
        payload: { name: "Secret Club" },
      })
    ).json() as Server;

    // Admin joins via community invite, then is promoted
    const adminInvite = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${comm.id}/invites`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    await ctx.app.inject({
      method: "POST",
      url: `/v1/invites/${(adminInvite.json() as { code: string }).code}/join`,
      headers: { authorization: `Bearer ${admin.tokens.access}` },
    });
    // Promote admin
    await ctx.app.inject({
      method: "PUT",
      url: `/v1/servers/${comm.id}/members/${admin.account}/role`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
      payload: { role: "admin" },
    });

    const nonexistentId = "nonexistent-community-id-999";

    // Identical 403 on GET, GET avatar (even with If-None-Match: *), PATCH, DELETE, GET invites
    for (const check of [
      { method: "GET" as const, suffix: "" },
      { method: "GET" as const, suffix: "/avatar", headers: { "if-none-match": "*" } },
      { method: "PATCH" as const, suffix: "", payload: { name: "Hacked" } },
      { method: "DELETE" as const, suffix: "" },
      { method: "GET" as const, suffix: "/invites" },
    ]) {
      const foreign = await ctx.app.inject({
        method: check.method,
        url: `/v1/servers/${comm.id}${check.suffix}`,
        headers: { authorization: `Bearer ${stranger.tokens.access}`, ...(check.headers ?? {}) },
        payload: check.payload,
      });
      const unknown = await ctx.app.inject({
        method: check.method,
        url: `/v1/servers/${nonexistentId}${check.suffix}`,
        headers: { authorization: `Bearer ${stranger.tokens.access}`, ...(check.headers ?? {}) },
        payload: check.payload,
      });
      expect(foreign.statusCode).toBe(403);
      expect(unknown.statusCode).toBe(403);
      expect(foreign.body).toBe(unknown.body);
    }

    // Admin can PATCH settings, but CANNOT DELETE community (owner-only)
    const adminPatch = await ctx.app.inject({
      method: "PATCH",
      url: `/v1/servers/${comm.id}`,
      headers: { authorization: `Bearer ${admin.tokens.access}` },
      payload: { description: "Updated by admin" },
    });
    expect(adminPatch.statusCode).toBe(200);
    expect((adminPatch.json() as Server).description).toBe("Updated by admin");

    const adminDelete = await ctx.app.inject({
      method: "DELETE",
      url: `/v1/servers/${comm.id}`,
      headers: { authorization: `Bearer ${admin.tokens.access}` },
    });
    expect(adminDelete.statusCode).toBe(403);

    // Owner cannot leave without deleting
    const ownerLeave = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${comm.id}/leave`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(ownerLeave.statusCode).toBe(400);

    // Owner deletes community -> 204, community gone, Announcements ACL revoked, General detached
    const ownerDelete = await ctx.app.inject({
      method: "DELETE",
      url: `/v1/servers/${comm.id}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(ownerDelete.statusCode).toBe(204);

    const afterDelete = await ctx.app.inject({
      method: "GET",
      url: `/v1/servers/${comm.id}`,
      headers: { authorization: `Bearer ${owner.tokens.access}` },
    });
    expect(afterDelete.statusCode).toBe(403);
  });
});
