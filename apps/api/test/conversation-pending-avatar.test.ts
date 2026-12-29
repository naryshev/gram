import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONVERSATION_AVATAR_MAX_BYTES,
  ConversationsListResponseSchema,
  MAX_PENDING_MEMBERS_PER_CONVERSATION,
} from "@gram/api-client";
import { acl, conversationPendingMembers, conversations } from "../src/db/schema.js";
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

function makeJpegDataUrl(extraBytes = 16): string {
  const buf = Buffer.alloc(3 + extraBytes, 0xab);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

function makePngDataUrl(extraBytes = 16): string {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const body = Buffer.alloc(extraBytes, 0x11);
  return `data:image/png;base64,${Buffer.concat([header, body]).toString("base64")}`;
}

function makeWebpDataUrl(extraBytes = 16): string {
  const buf = Buffer.alloc(12 + extraBytes, 0x22);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(4 + extraBytes, 4);
  buf.write("WEBP", 8, "ascii");
  return `data:image/webp;base64,${buf.toString("base64")}`;
}

describe("Conversation pending members & group avatar API", () => {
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
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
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

  async function createGroup(who: Session, members: string[] = [], name?: string) {
    const res = await call(who, "POST", "/v1/groups", {
      members,
      ...(name ? { name } : {}),
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { conversationId: string; topicId: string };
  }

  async function list(who: Session) {
    const res = await call(who, "GET", "/v1/conversations");
    expect(res.statusCode).toBe(200);
    return ConversationsListResponseSchema.parse(res.json());
  }

  const pendingDenied = {
    error: { code: "FORBIDDEN", message: "only owners or admins may manage pending members" },
  };
  const updateDenied = {
    error: { code: "FORBIDDEN", message: "only owners or admins may update a conversation" },
  };

  describe("pending members authz & behavior", () => {
    it("allows owner and admin, denies regular/removed/non-member/unknown/hidden with identical 403 bodies, and rejects DMs", async () => {
      const owner = await session();
      const admin = await session();
      const member = await session();
      const outsider = await session();
      const invitee1 = nextAccount();
      const invitee2 = nextAccount();

      const group = await createGroup(owner, [admin.account, member.account], "Founders");
      await api()
        .db.update(acl)
        .set({ role: "admin" })
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, admin.account)));

      // Unauthenticated -> 401
      expect((await call(null, "POST", `/v1/conversations/${group.conversationId}/pending`, { account: invitee1 })).statusCode).toBe(401);
      expect((await call(null, "DELETE", `/v1/conversations/${group.conversationId}/pending/${invitee1}`)).statusCode).toBe(401);
      expect((await call(null, "POST", `/v1/conversations/${group.conversationId}/pending/complete`, { account: invitee1 })).statusCode).toBe(401);

      // Owner adds invitee1
      const addOwner = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: invitee1,
      });
      expect(addOwner.statusCode).toBe(200);
      expect(addOwner.json()).toMatchObject({
        conversationId: group.conversationId,
        account: invitee1,
        invitedBy: owner.account,
        created: true,
      });

      // Idempotent re-add
      const addAgain = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: invitee1,
      });
      expect(addAgain.statusCode).toBe(200);
      expect(addAgain.json()).toMatchObject({
        conversationId: group.conversationId,
        account: invitee1,
        invitedBy: owner.account,
        created: false,
      });

      // Already a member -> 409
      const alreadyMem = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: member.account,
      });
      expect(alreadyMem.statusCode).toBe(409);

      // Admin adds invitee2
      const addAdmin = await call(admin, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: invitee2,
      });
      expect(addAdmin.statusCode).toBe(200);
      expect(addAdmin.json()).toMatchObject({ account: invitee2, invitedBy: admin.account, created: true });

      // Regular member sees pendingMembers in GET /v1/conversations, outsider does NOT
      const memberList = await list(member);
      const memberConv = memberList.conversations.find((c) => c.id === group.conversationId)!;
      expect(memberConv.pendingMembers?.map((p) => p.account)).toEqual([invitee1, invitee2]);
      const outsiderList = await list(outsider);
      expect(outsiderList.conversations.find((c) => c.id === group.conversationId)).toBeUndefined();

      // Regular member, outsider, and unknown ID get identical 403 bodies on all write endpoints
      const unknownId = "nonexistent-conv-pending";
      for (const [who, id] of [
        [member, group.conversationId],
        [outsider, group.conversationId],
        [outsider, unknownId],
        [owner, unknownId],
      ] as const) {
        const p = await call(who, "POST", `/v1/conversations/${id}/pending`, { account: nextAccount() });
        expect(p.statusCode).toBe(403);
        expect(p.json()).toEqual(pendingDenied);

        const d = await call(who, "DELETE", `/v1/conversations/${id}/pending/${invitee1}`);
        expect(d.statusCode).toBe(403);
        expect(d.json()).toEqual(pendingDenied);

        const c = await call(who, "POST", `/v1/conversations/${id}/pending/complete`, { account: invitee1 });
        expect(c.statusCode).toBe(403);
        expect(c.json()).toEqual(pendingDenied);
      }

      // Remove admin from ACL -> loses access (403) and no longer sees conversation
      await api()
        .db.delete(acl)
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, admin.account)));
      const removedAdminAdd = await call(admin, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: nextAccount(),
      });
      expect(removedAdminAdd.statusCode).toBe(403);
      expect(removedAdminAdd.json()).toEqual(pendingDenied);
      expect((await list(admin)).conversations.find((c) => c.id === group.conversationId)).toBeUndefined();

      // Delete pending member (and idempotent second delete)
      const del1 = await call(owner, "DELETE", `/v1/conversations/${group.conversationId}/pending/${invitee2}`);
      expect(del1.statusCode).toBe(200);
      expect(del1.json()).toEqual({ conversationId: group.conversationId, account: invitee2, removed: true });
      const del2 = await call(owner, "DELETE", `/v1/conversations/${group.conversationId}/pending/${invitee2}`);
      expect(del2.statusCode).toBe(200);
      expect(del2.json()).toEqual({ conversationId: group.conversationId, account: invitee2, removed: false });

      // Hidden conversation -> identical 403 body for writes and hidden from GET
      const hiddenGroup = await createGroup(owner, [], "Hidden");
      await api()
        .db.update(conversations)
        .set({ hiddenAt: new Date() })
        .where(eq(conversations.id, hiddenGroup.conversationId));
      const hiddenPost = await call(owner, "POST", `/v1/conversations/${hiddenGroup.conversationId}/pending`, {
        account: nextAccount(),
      });
      expect(hiddenPost.statusCode).toBe(403);
      expect(hiddenPost.json()).toEqual(pendingDenied);
      expect((await list(owner)).conversations.find((c) => c.id === hiddenGroup.conversationId)).toBeUndefined();

      // DM & self-DM -> 400
      const dmRes = await call(owner, "POST", "/v1/dms", { peer: outsider.account });
      const dm = dmRes.json() as { conversationId: string };
      const selfDmRes = await call(owner, "POST", "/v1/topics", {
        kind: "conversation",
        members: [owner.account],
      });
      expect(selfDmRes.statusCode).toBe(200);
      const selfDm = selfDmRes.json() as { conversationId: string };
      expect(selfDm.conversationId).toBeTruthy();
      for (const dmId of [dm.conversationId, selfDm.conversationId]) {
        expect((await call(owner, "POST", `/v1/conversations/${dmId}/pending`, { account: nextAccount() })).statusCode).toBe(400);
        expect((await call(owner, "DELETE", `/v1/conversations/${dmId}/pending/${nextAccount()}`)).statusCode).toBe(400);
        expect((await call(owner, "POST", `/v1/conversations/${dmId}/pending/complete`, { account: nextAccount() })).statusCode).toBe(400);
      }
    });

    it("complete atomically removes pending row and adds ACL member, rejects never-pending accounts, and blocks demoted inviters", async () => {
      const owner = await session();
      const admin = await session();
      const invitee = await session();
      const neverPending = nextAccount();

      const group = await createGroup(owner, [admin.account], "Complete test");
      await api()
        .db.update(acl)
        .set({ role: "admin" })
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, admin.account)));

      // Admin invites invitee
      expect(
        (await call(admin, "POST", `/v1/conversations/${group.conversationId}/pending`, { account: invitee.account })).statusCode,
      ).toBe(200);

      // Demote admin to member -> cannot complete even though they were invited_by
      await api()
        .db.update(acl)
        .set({ role: "member" })
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, admin.account)));
      const demotedComplete = await call(admin, "POST", `/v1/conversations/${group.conversationId}/pending/complete`, {
        account: invitee.account,
      });
      expect(demotedComplete.statusCode).toBe(403);
      expect(demotedComplete.json()).toEqual(pendingDenied);

      // Owner cannot complete an account that was NEVER pending -> 404, ACL untouched
      const fakeComplete = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending/complete`, {
        account: neverPending,
      });
      expect(fakeComplete.statusCode).toBe(404);
      const aclCheck = await api()
        .db.select()
        .from(acl)
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, neverPending)));
      expect(aclCheck).toHaveLength(0);

      // Owner completes invitee -> pending row deleted, ACL row inserted with role 'member'
      const ok1 = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending/complete`, {
        account: invitee.account,
      });
      expect(ok1.statusCode).toBe(200);
      expect(ok1.json()).toEqual({
        conversationId: group.conversationId,
        account: invitee.account,
        completed: true,
      });

      const pendingAfter = await api()
        .db.select()
        .from(conversationPendingMembers)
        .where(eq(conversationPendingMembers.conversationId, group.conversationId));
      expect(pendingAfter).toHaveLength(0);

      const aclRow = await api()
        .db.select()
        .from(acl)
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, invitee.account)));
      expect(aclRow).toHaveLength(1);
      expect(aclRow[0]!.role).toBe("member");

      // Idempotent second complete returns 200
      const ok2 = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending/complete`, {
        account: invitee.account,
      });
      expect(ok2.statusCode).toBe(200);
      expect(ok2.json()).toEqual({
        conversationId: group.conversationId,
        account: invitee.account,
        completed: true,
      });

      // Invitee now sees the conversation in GET /v1/conversations
      const inviteeList = await list(invitee);
      expect(inviteeList.conversations.find((c) => c.id === group.conversationId)).toBeDefined();
    });

    it("enforces per-conversation cap, rate limit (429), cascade delete, and DB account CHECK", async () => {
      const owner = await session();
      const group = await createGroup(owner, [], "Cap test");

      for (let i = 0; i < MAX_PENDING_MEMBERS_PER_CONVERSATION; i++) {
        rateLimiter.reset();
        const res = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending`, {
          account: nextAccount(),
        });
        expect(res.statusCode).toBe(200);
      }

      // 51st pending member is rejected
      rateLimiter.reset();
      const overCap = await call(owner, "POST", `/v1/conversations/${group.conversationId}/pending`, {
        account: nextAccount(),
      });
      expect(overCap.statusCode).toBe(400);

      // Rate limit: 30 requests allowed, 31st -> 429
      rateLimiter.reset();
      const rlGroup = await createGroup(owner, [], "RL test");
      const target = nextAccount();
      for (let i = 0; i < 30; i++) {
        const res = await call(owner, "POST", `/v1/conversations/${rlGroup.conversationId}/pending`, {
          account: target,
        });
        expect(res.statusCode).toBe(200);
      }
      const throttled = await call(owner, "POST", `/v1/conversations/${rlGroup.conversationId}/pending`, {
        account: target,
      });
      expect(throttled.statusCode).toBe(429);

      // DB CHECK rejects non-native account
      await expect(
        api().sql`INSERT INTO conversation_pending_members (conversation_id, account, invited_by) VALUES (${rlGroup.conversationId}, '0x1234', ${owner.account})`,
      ).rejects.toMatchObject({ code: "23514" });

      // Cascade delete removes pending rows when conversation is deleted
      await api().db.delete(acl).where(eq(acl.conversationId, rlGroup.conversationId));
      await api().db.delete(conversations).where(eq(conversations.id, rlGroup.conversationId));
      const remaining = await api()
        .db.select()
        .from(conversationPendingMembers)
        .where(eq(conversationPendingMembers.conversationId, rlGroup.conversationId));
      expect(remaining).toHaveLength(0);
    });
  });

  describe("group avatar validation, authz & delivery", () => {
    it("accepts jpeg, png, webp, removes with null, and delivers to members including later joiners", async () => {
      const owner = await session();
      const admin = await session();
      const member = await session();
      const outsider = await session();
      const group = await createGroup(owner, [admin.account, member.account], "Photos");
      await api()
        .db.update(acl)
        .set({ role: "admin" })
        .where(and(eq(acl.conversationId, group.conversationId), eq(acl.account, admin.account)));

      for (const [label, dataUrl] of [
        ["jpeg", makeJpegDataUrl()],
        ["png", makePngDataUrl()],
        ["webp", makeWebpDataUrl()],
      ] as const) {
        const res = await call(label === "png" ? admin : owner, "PATCH", `/v1/conversations/${group.conversationId}`, {
          avatar: dataUrl,
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
          conversationId: group.conversationId,
          name: "Photos",
          avatar: dataUrl,
        });
        const listed = await list(member);
        expect(listed.conversations.find((c) => c.id === group.conversationId)?.avatar).toBe(dataUrl);
      }

      // Remove avatar with null
      const removed = await call(owner, "PATCH", `/v1/conversations/${group.conversationId}`, {
        avatar: null,
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json()).toEqual({
        conversationId: group.conversationId,
        name: "Photos",
        avatar: null,
      });
      expect((await list(member)).conversations.find((c) => c.id === group.conversationId)?.avatar).toBeNull();

      // Authz: regular member, outsider, unknown ID, hidden row -> identical 403
      const hidden = await createGroup(owner, [], "Hidden avatar");
      await api()
        .db.update(conversations)
        .set({ hiddenAt: new Date() })
        .where(eq(conversations.id, hidden.conversationId));
      for (const [who, id] of [
        [member, group.conversationId],
        [outsider, group.conversationId],
        [outsider, "nonexistent-avatar-conv"],
        [owner, hidden.conversationId],
      ] as const) {
        const res = await call(who, "PATCH", `/v1/conversations/${id}`, { avatar: makePngDataUrl() });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual(updateDenied);
      }

      // DM -> 400
      const dm = (await call(owner, "POST", "/v1/dms", { peer: outsider.account })).json() as {
        conversationId: string;
      };
      const dmPatch = await call(owner, "PATCH", `/v1/conversations/${dm.conversationId}`, {
        avatar: makePngDataUrl(),
      });
      expect(dmPatch.statusCode).toBe(400);
    });

    it("rejects SVG, GIF, mismatched magic bytes, oversize, bad base64, unknown fields, and enforces DB CHECK", async () => {
      const owner = await session();
      const group = await createGroup(owner, [], "Validation");
      const url = `/v1/conversations/${group.conversationId}`;

      const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
      const gifHeader = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
      const gif = `data:image/gif;base64,${gifHeader.toString("base64")}`;
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
      const mismatchedJpeg = `data:image/jpeg;base64,${pngBytes.toString("base64")}`;
      const mismatchedWebp = `data:image/webp;base64,${pngBytes.toString("base64")}`;
      const oversizePng = makePngDataUrl(CONVERSATION_AVATAR_MAX_BYTES - 7); // 40,961 decoded bytes
      const badB64Len = "data:image/png;base64,iVBORw0KGgo"; // not % 4
      // Craft guaranteed non-canonical base64: 0xff 0xd8 0xff 0x00 -> /9j/AA==, flip trailing unused bit -> /9j/AB==
      const nonCanonicalJpeg = "data:image/jpeg;base64,/9j/AB==";
      const whitespaceB64 = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0x00]).toString("base64")} `;

      for (const bad of [
        svg,
        gif,
        mismatchedJpeg,
        mismatchedWebp,
        oversizePng,
        badB64Len,
        nonCanonicalJpeg,
        whitespaceB64,
        "https://example.com/a.png",
        "javascript:alert(1)",
        "",
      ]) {
        const res = await call(owner, "PATCH", url, { avatar: bad });
        expect(res.statusCode, `expected 400 for ${bad.slice(0, 40)}`).toBe(400);
      }

      // Empty body and unknown field (.strict()) -> 400
      expect((await call(owner, "PATCH", url, {})).statusCode).toBe(400);
      expect((await call(owner, "PATCH", url, { avatar: null, extra: true })).statusCode).toBe(400);

      // Exact 40 KiB decoded succeeds
      const exactMaxPng = makePngDataUrl(CONVERSATION_AVATAR_MAX_BYTES - 8);
      const exactRes = await call(owner, "PATCH", url, { avatar: exactMaxPng });
      expect(exactRes.statusCode).toBe(200);

      // DB CHECK constraint rejects > 55,000 chars directly
      await expect(
        api().sql`UPDATE conversations SET avatar = ${"a".repeat(55_001)} WHERE id = ${group.conversationId}`,
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
});
