import { createHash } from "node:crypto";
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
  return "data:image/jpeg;base64," + Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]),
    Buffer.alloc(extraBytes, 0xab),
    Buffer.from([0xff, 0xd9]),
  ]).toString("base64");
}

/** Produces a PNG of exactly 8 + extraBytes bytes (minimum extraBytes: 24). */
function makePngDataUrl(extraBytes = 40): string {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const payload = Buffer.alloc(extraBytes - 24, 0x11);
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write("IDAT", 4, "ascii");
  payload.copy(chunk, 8);
  const end = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return "data:image/png;base64," + Buffer.concat([signature, chunk, end]).toString("base64");
}

function hashOf(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

function appendToDataUrl(value: string, suffix: Buffer): string {
  const [prefix, data] = value.split(",");
  return prefix + "," + Buffer.concat([Buffer.from(data!, "base64"), suffix]).toString("base64");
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

      // Only owners and admins see pendingMembers; plain members get an empty list.
      const memberConv = (await list(member)).conversations.find((c) => c.id === group.conversationId)!;
      expect(memberConv.pendingMembers).toEqual([]);
      for (const who of [owner, admin]) {
        const managed = (await list(who)).conversations.find((c) => c.id === group.conversationId)!;
        expect(managed.pendingMembers?.map((p) => p.account)).toEqual([invitee1, invitee2]);
      }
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
        const summary = listed.conversations.find((c) => c.id === group.conversationId)!;
        expect(summary).not.toHaveProperty("avatar");
        expect(summary.avatarHash).toBe(hashOf(dataUrl));
        const avatar = await call(member, "GET", "/v1/conversations/" + group.conversationId + "/avatar");
        expect(avatar.statusCode).toBe(200);
        expect(avatar.json()).toEqual({
          conversationId: group.conversationId,
          avatar: dataUrl,
          avatarHash: hashOf(dataUrl),
        });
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
      expect((await list(member)).conversations.find((c) => c.id === group.conversationId)?.avatarHash).toBeNull();
      const noAvatar = await call(member, "GET", "/v1/conversations/" + group.conversationId + "/avatar");
      expect(noAvatar.json()).toEqual({ conversationId: group.conversationId, avatar: null, avatarHash: null });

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

  describe("security review regressions", () => {
    function aclCall(who: Session, id: string, add: string[], remove: string[]) {
      return call(who, "PUT", "/v1/conversations/" + id + "/acl", { add, remove, sig: "c2ln" });
    }
    function pending(who: Session, id: string, account: string) {
      return call(who, "POST", "/v1/conversations/" + id + "/pending", { account });
    }
    function complete(who: Session, id: string, account: string) {
      return call(who, "POST", "/v1/conversations/" + id + "/pending/complete", { account });
    }
    async function roles(id: string, account: string): Promise<string[]> {
      const rows = await api()
        .db.select({ role: acl.role })
        .from(acl)
        .where(and(eq(acl.conversationId, id), eq(acl.account, account)));
      return rows.map((row) => row.role);
    }
    async function pendingAccounts(id: string): Promise<string[]> {
      const rows = await api()
        .db.select({ account: conversationPendingMembers.account })
        .from(conversationPendingMembers)
        .where(eq(conversationPendingMembers.conversationId, id));
      return rows.map((row) => row.account);
    }
    async function injectPending(id: string, account: string, invitedBy: string) {
      await api()
        .db.insert(conversationPendingMembers)
        .values({ conversationId: id, account, invitedBy })
        .onConflictDoNothing();
    }
    async function setRole(id: string, account: string, role: string) {
      await api()
        .db.update(acl)
        .set({ role })
        .where(and(eq(acl.conversationId, id), eq(acl.account, account)));
    }

    /** Start requests while holding the conversation lock, then release them together. */
    async function whileLocked<T>(
      id: string,
      starts: Array<() => PromiseLike<T>>,
      change?: (tx: Parameters<Parameters<Ctx["db"]["transaction"]>[0]>[0]) => Promise<void>,
    ): Promise<T[]> {
      let running: Promise<T>[] = [];
      await api().db.transaction(async (tx) => {
        await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, id)).for("update");
        running = starts.map((start) => Promise.resolve(start()));
        const deadline = Date.now() + 5000;
        for (;;) {
          const rows = (await api().sql.unsafe(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          )) as unknown as Array<{ n: number }>;
          if (Number(rows[0]?.n ?? 0) >= starts.length) break;
          if (Date.now() > deadline) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (change) await change(tx);
      });
      return Promise.all(running);
    }

    it("does not re-add a member removed through the ACL after a pending invite", async () => {
      const owner = await session();
      const target = nextAccount();
      const { conversationId: id } = await createGroup(owner, [], "Stale pending");

      expect((await pending(owner, id, target)).statusCode).toBe(200);
      expect((await aclCall(owner, id, [target], [])).statusCode).toBe(200);
      expect(await roles(id, target)).toEqual(["member"]);
      expect((await aclCall(owner, id, [], [target])).statusCode).toBe(200);
      expect(await roles(id, target)).toEqual([]);

      const res = await complete(owner, id, target);
      expect(res.statusCode).toBe(404);
      expect(await roles(id, target)).toEqual([]);
      expect(await pendingAccounts(id)).toEqual([]);

      // Only a new explicit invite can add the account again.
      expect((await pending(owner, id, target)).statusCode).toBe(200);
      expect((await complete(owner, id, target)).statusCode).toBe(200);
      expect(await roles(id, target)).toEqual(["member"]);
    });

    it("ACL add and ACL remove each clear that account's pending row only", async () => {
      const owner = await session();
      const added = nextAccount();
      const removed = nextAccount();
      const removedMember = await session();
      const untouched = nextAccount();
      const { conversationId: id } = await createGroup(owner, [removedMember.account], "ACL clears");
      const other = await createGroup(owner, [], "Other group");

      for (const account of [added, removed, untouched]) {
        expect((await pending(owner, id, account)).statusCode).toBe(200);
      }
      expect((await pending(owner, other.conversationId, added)).statusCode).toBe(200);

      expect((await aclCall(owner, id, [added], [])).statusCode).toBe(200);
      expect((await pendingAccounts(id)).sort()).toEqual([removed, untouched].sort());

      await injectPending(id, removedMember.account, owner.account);
      expect((await aclCall(owner, id, [], [removed, removedMember.account])).statusCode).toBe(200);
      expect(await pendingAccounts(id)).toEqual([untouched]);
      expect(await roles(id, removedMember.account)).toEqual([]);
      expect(await pendingAccounts(other.conversationId)).toEqual([added]);

      // A rejected ACL change rolls back and leaves pending rows intact.
      const admin = await session();
      expect((await aclCall(owner, id, [admin.account], [])).statusCode).toBe(200);
      await setRole(id, admin.account, "admin");
      const rejected = await aclCall(admin, id, [untouched], [owner.account]);
      expect(rejected.statusCode).toBe(403);
      expect(await pendingAccounts(id)).toEqual([untouched]);
      expect(await roles(id, untouched)).toEqual([]);
    });

    it("complete concurrent with ACL remove never leaves the removed member present", async () => {
      const owner = await session();
      const { conversationId: id } = await createGroup(owner, [], "Race removal");

      for (let round = 0; round < 6; round++) {
        rateLimiter.reset();
        const target = nextAccount();
        expect((await pending(owner, id, target)).statusCode).toBe(200);
        if (round % 2 === 0) {
          // Legacy stale state: the account is already a member and still has a pending row.
          await api().db.insert(acl).values({ conversationId: id, account: target, role: "member" });
        }
        const calls =
          round < 3
            ? [() => complete(owner, id, target), () => aclCall(owner, id, [], [target])]
            : [() => aclCall(owner, id, [], [target]), () => complete(owner, id, target)];
        const results =
          round % 3 === 2
            ? await whileLocked(id, calls)
            : await Promise.all(calls.map((start) => Promise.resolve(start())));
        for (const result of results) expect([200, 404]).toContain(result.statusCode);

        // If complete won first, the removal must still remove the member afterwards.
        // If removal won first, complete must not insert the account.
        expect(await roles(id, target), "round " + round).toEqual([]);
        expect(await pendingAccounts(id)).toEqual([]);
      }
    });

    it("removed admin calling complete gets 403, including when removed while waiting", async () => {
      const owner = await session();
      const admin = await session();
      const target = nextAccount();
      const { conversationId: id } = await createGroup(owner, [admin.account], "Removed admin");
      await setRole(id, admin.account, "admin");
      expect((await pending(admin, id, target)).statusCode).toBe(200);

      // The admin is authorized before the lock, but loses access while waiting for it.
      const [raced] = await whileLocked(id, [() => complete(admin, id, target)], async (tx) => {
        await tx.delete(acl).where(and(eq(acl.conversationId, id), eq(acl.account, admin.account)));
      });
      expect(raced!.statusCode).toBe(403);
      expect(raced!.json()).toEqual(pendingDenied);

      const res = await complete(admin, id, target);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual(pendingDenied);
      expect(await roles(id, target)).toEqual([]);
      expect(await pendingAccounts(id)).toEqual([target]);
    });

    it("complete keeps the role of an existing owner or admin", async () => {
      const owner = await session();
      const admin = await session();
      const { conversationId: id } = await createGroup(owner, [admin.account], "Keep roles");
      await setRole(id, admin.account, "admin");

      for (const target of [owner, admin]) {
        await injectPending(id, target.account, owner.account);
        const withPending = await complete(owner, id, target.account);
        expect(withPending.statusCode).toBe(200);
        expect(await pendingAccounts(id)).toEqual([]);

        const withoutPending = await complete(owner, id, target.account);
        expect(withoutPending.statusCode).toBe(200);
      }
      expect(await roles(id, owner.account)).toEqual(["owner"]);
      expect(await roles(id, admin.account)).toEqual(["admin"]);
    });

    it("concurrent completes are idempotent and create one member", async () => {
      const owner = await session();
      const target = nextAccount();
      const { conversationId: id } = await createGroup(owner, [], "Concurrent complete");
      expect((await pending(owner, id, target)).statusCode).toBe(200);

      const results = await whileLocked(id, [
        () => complete(owner, id, target),
        () => complete(owner, id, target),
        () => complete(owner, id, target),
      ]);
      for (const result of results) {
        expect(result.statusCode).toBe(200);
        expect(result.json()).toEqual({ conversationId: id, account: target, completed: true });
      }
      expect(await roles(id, target)).toEqual(["member"]);
      expect(await pendingAccounts(id)).toEqual([]);
    });

    it("complete racing with DELETE pending has exactly one winner", async () => {
      const owner = await session();
      const { conversationId: id } = await createGroup(owner, [], "Complete vs delete");

      for (let round = 0; round < 4; round++) {
        rateLimiter.reset();
        const target = nextAccount();
        expect((await pending(owner, id, target)).statusCode).toBe(200);
        const doComplete = () => complete(owner, id, target);
        const doDelete = () => call(owner, "DELETE", "/v1/conversations/" + id + "/pending/" + target);
        let completed;
        let deleted;
        if (round % 2 === 0) {
          [completed, deleted] = await whileLocked(id, [doComplete, doDelete]);
        } else {
          [deleted, completed] = await whileLocked(id, [doDelete, doComplete]);
        }
        expect(deleted!.statusCode).toBe(200);
        if (completed!.statusCode === 200) {
          expect(deleted!.json().removed).toBe(false);
          expect(await roles(id, target)).toEqual(["member"]);
        } else {
          expect(completed!.statusCode).toBe(404);
          expect(deleted!.json().removed).toBe(true);
          expect(await roles(id, target)).toEqual([]);
        }
        expect(await pendingAccounts(id)).toEqual([]);
      }
    });

    it("rejects complete on DMs and self-DMs even with an injected pending row", async () => {
      const owner = await session();
      const peer = await session();
      const target = nextAccount();
      const dm = (await call(owner, "POST", "/v1/dms", { peer: peer.account })).json() as {
        conversationId: string;
      };
      const self = (
        await call(owner, "POST", "/v1/topics", { kind: "conversation", members: [owner.account] })
      ).json() as { conversationId: string };

      for (const id of [dm.conversationId, self.conversationId]) {
        await injectPending(id, target, owner.account);
        const res = await complete(owner, id, target);
        expect(res.statusCode).toBe(400);
        expect(await roles(id, target)).toEqual([]);
        expect(await pendingAccounts(id)).toEqual([target]);
      }
    });

    it("supports pending add, remove and complete on a server channel for channel admins only", async () => {
      const owner = await session();
      const member = await session();
      const target = nextAccount();
      const cancelled = nextAccount();
      const { conversationId: id } = await createGroup(owner, [member.account], "general");
      await api().db.update(conversations).set({ kind: "channel" }).where(eq(conversations.id, id));

      const denied = await pending(member, id, target);
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toEqual(pendingDenied);

      expect((await pending(owner, id, target)).statusCode).toBe(200);
      expect((await pending(owner, id, cancelled)).statusCode).toBe(200);
      const channel = (await list(owner)).conversations.find((c) => c.id === id)!;
      expect(channel.kind).toBe("channel");
      expect(channel.pendingMembers?.map((p) => p.account).sort()).toEqual([target, cancelled].sort());

      expect((await call(owner, "DELETE", "/v1/conversations/" + id + "/pending/" + cancelled)).statusCode).toBe(200);
      expect((await complete(owner, id, target)).statusCode).toBe(200);
      expect(await roles(id, target)).toEqual(["member"]);
      expect(await roles(id, cancelled)).toEqual([]);
      expect(await pendingAccounts(id)).toEqual([]);
    });

    it("complete on a hidden conversation returns the same 403 and changes nothing", async () => {
      const owner = await session();
      const target = nextAccount();
      const { conversationId: id } = await createGroup(owner, [], "Hidden complete");
      expect((await pending(owner, id, target)).statusCode).toBe(200);
      await api().db.update(conversations).set({ hiddenAt: new Date() }).where(eq(conversations.id, id));

      for (const res of [
        await complete(owner, id, target),
        await call(owner, "DELETE", "/v1/conversations/" + id + "/pending/" + target),
      ]) {
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual(pendingDenied);
      }
      expect(await roles(id, target)).toEqual([]);
      expect(await pendingAccounts(id)).toEqual([target]);
    });

    it("rejects trailing data after the end of PNG, JPEG and WebP images", async () => {
      const owner = await session();
      const { conversationId: id } = await createGroup(owner, [], "Trailing data");
      const url = "/v1/conversations/" + id;
      const trailing = Buffer.from("<script>alert(1)</script>");

      for (const [label, image] of [
        ["png", makePngDataUrl()],
        ["jpeg", makeJpegDataUrl()],
        ["webp", makeWebpDataUrl()],
      ] as const) {
        expect((await call(owner, "PATCH", url, { avatar: image })).statusCode, label).toBe(200);
        const res = await call(owner, "PATCH", url, { avatar: appendToDataUrl(image, trailing) });
        expect(res.statusCode, label + " trailing").toBe(400);
      }

      // JPEG trailing data that itself ends in FF D9 is still rejected.
      const fakeEnd = appendToDataUrl(makeJpegDataUrl(), Buffer.concat([trailing, Buffer.from([0xff, 0xd9])]));
      expect((await call(owner, "PATCH", url, { avatar: fakeEnd })).statusCode).toBe(400);

      // Truncated images are rejected.
      for (const image of [makePngDataUrl(), makeJpegDataUrl(), makeWebpDataUrl()]) {
        const [prefix, data] = image.split(",");
        const bytes = Buffer.from(data!, "base64");
        const truncated = prefix + "," + bytes.subarray(0, bytes.length - 2).toString("base64");
        expect((await call(owner, "PATCH", url, { avatar: truncated })).statusCode).toBe(400);
      }
    });

    it("accepts a JPEG whose metadata contains an embedded thumbnail and progressive scans", async () => {
      const owner = await session();
      const { conversationId: id } = await createGroup(owner, [], "Thumbnail");
      const thumbnail = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
      const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, thumbnail.length + 2]), thumbnail]);
      const jpeg = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        app1,
        Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33]),
        Buffer.from([0xff, 0xc4, 0x00, 0x03, 0x00]),
        Buffer.from([0xff, 0xda, 0x00, 0x02, 0x44]),
        Buffer.from([0xff, 0xd9]),
      ]);
      const avatar = "data:image/jpeg;base64," + jpeg.toString("base64");
      const res = await call(owner, "PATCH", "/v1/conversations/" + id, { avatar });
      expect(res.statusCode).toBe(200);
    });

    it("rejects uppercase MIME, extra parameters, URL-safe base64, RIFF without WEBP, and bodies over 64 KiB", async () => {
      const owner = await session();
      const { conversationId: id } = await createGroup(owner, [], "Avatar edges");
      const url = "/v1/conversations/" + id;
      const png = makePngDataUrl();
      const jpeg = makeJpegDataUrl();
      const webp = makeWebpDataUrl();

      // Bytes that encode to + and / in standard base64.
      const payload = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, 0xfb, 0xff, 0x00, 0xfe, 0xff, 0xd9]);
      const standard = payload.toString("base64");
      expect(standard).toMatch(/[+/]/);
      const urlSafe = standard.replace(/\+/g, "-").replace(/\//g, "_");

      const riff = Buffer.alloc(20);
      riff.write("RIFF", 0, "ascii");
      riff.writeUInt32LE(12, 4);
      riff.write("WAVE", 8, "ascii");

      const cases: Array<[string, string]> = [
        ["uppercase jpeg", jpeg.replace("data:image/jpeg", "data:image/JPEG")],
        ["uppercase png", png.replace("data:image/png", "data:image/Png")],
        ["uppercase data", webp.replace("data:", "DATA:")],
        ["extra param", png.replace(";base64,", ";charset=utf-8;base64,")],
        ["extra param after", png.replace(";base64,", ";base64;charset=utf-8,")],
        ["url-safe base64", "data:image/jpeg;base64," + urlSafe],
        ["RIFF without WEBP", "data:image/webp;base64," + riff.toString("base64")],
      ];
      for (const [label, avatar] of cases) {
        const res = await call(owner, "PATCH", url, { avatar });
        expect(res.statusCode, label).toBe(400);
      }
      expect(
        (await call(owner, "PATCH", url, { avatar: "data:image/jpeg;base64," + standard })).statusCode,
      ).toBe(200);

      const tooLarge = await call(owner, "PATCH", url, {
        avatar: "data:image/png;base64," + "A".repeat(66 * 1024),
      });
      expect(tooLarge.statusCode).toBe(413);

      const stored = await api().db.select({ avatar: conversations.avatar }).from(conversations).where(eq(conversations.id, id));
      expect(stored[0]!.avatar).toBe("data:image/jpeg;base64," + standard);
    });

    it("serves avatars to members with ETag and If-None-Match, and denies everyone else identically", async () => {
      const owner = await session();
      const member = await session();
      const outsider = await session();
      const { conversationId: id } = await createGroup(owner, [member.account], "ETag");
      const image = makeWebpDataUrl();
      await call(owner, "PATCH", "/v1/conversations/" + id, { avatar: image });
      const url = "/v1/conversations/" + id + "/avatar";
      const conditional = (who: Session | null, target: string, etag: string) =>
        api().app.inject({
          method: "GET",
          url: target,
          headers: {
            ...(who ? { authorization: "Bearer " + who.access } : {}),
            "if-none-match": etag,
          },
        });

      const first = await call(member, "GET", url);
      expect(first.statusCode).toBe(200);
      expect(first.headers["x-content-type-options"]).toBe("nosniff");
      const etag = String(first.headers.etag);
      expect(etag).toBe('"' + hashOf(image) + '"');

      for (const header of [etag, "W/" + etag, '"other", ' + etag, "*"]) {
        const cached = await conditional(member, url, header);
        expect(cached.statusCode, header).toBe(304);
        expect(cached.body).toBe("");
        expect(cached.headers.etag).toBe(etag);
      }
      expect((await conditional(member, url, '"different"')).statusCode).toBe(200);

      const replacement = makePngDataUrl();
      await call(owner, "PATCH", "/v1/conversations/" + id, { avatar: replacement });
      const changed = await conditional(owner, url, etag);
      expect(changed.statusCode).toBe(200);
      expect(changed.json().avatar).toBe(replacement);
      expect(changed.headers.etag).not.toBe(etag);

      const denied = {
        error: { code: "FORBIDDEN", message: "account is not on the conversation ACL" },
      };
      for (const res of [
        await call(outsider, "GET", url),
        await call(outsider, "GET", "/v1/conversations/unknown-avatar-id/avatar"),
        await conditional(outsider, url, etag),
      ]) {
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual(denied);
      }
      expect((await call(null, "GET", url)).statusCode).toBe(401);

      // Removed member loses access, even with a matching ETag.
      expect((await aclCall(owner, id, [], [member.account])).statusCode).toBe(200);
      const removed = await conditional(member, url, String(changed.headers.etag));
      expect(removed.statusCode).toBe(403);
      expect(removed.json()).toEqual(denied);

      // Hidden conversation is treated like non-member access.
      await api().db.update(conversations).set({ hiddenAt: new Date() }).where(eq(conversations.id, id));
      const hidden = await call(owner, "GET", url);
      expect(hidden.statusCode).toBe(403);
      expect(hidden.json()).toEqual(denied);
    });
  });
});
