import { eq } from "drizzle-orm";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConversationsListResponseSchema } from "@gram/api-client";
import { devices } from "../src/db/schema.js";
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

function mlsAppEnvelope(): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: new Uint8Array([1, 2, 3, 4]),
    }),
  );
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("GET /v1/conversations", () => {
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

  function call(who: Session | null, method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: unknown) {
    return api().app.inject({
      method,
      url,
      headers: who ? { authorization: `Bearer ${who.access}` } : {},
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  async function list(who: Session) {
    const res = await call(who, "GET", "/v1/conversations");
    expect(res.statusCode).toBe(200);
    return ConversationsListResponseSchema.parse(res.json());
  }

  async function createGroup(who: Session, body: Record<string, unknown>) {
    const res = await call(who, "POST", "/v1/groups", body);
    expect(res.statusCode).toBe(200);
    return res.json() as { conversationId: string; topicId: string };
  }

  it("returns 401 without a bearer token", async () => {
    const res = await call(null, "GET", "/v1/conversations");
    expect(res.statusCode).toBe(401);
  });

  it("returns 401 for a revoked device", async () => {
    const who = await session();
    await api()
      .db.update(devices)
      .set({ status: "revoked" })
      .where(eq(devices.devicePk, who.device.devicePk));
    const res = await call(who, "GET", "/v1/conversations");
    expect(res.statusCode).toBe(401);
  });

  it("returns an empty list for an account with no conversations", async () => {
    const who = await session();
    expect(await list(who)).toEqual({ conversations: [] });
  });

  it("lists solo groups created with members: [] and members: [self]", async () => {
    const alice = await session();
    const empty = await createGroup(alice, { members: [] });
    const selfOnly = await createGroup(alice, { members: [alice.account] });
    const body = await list(alice);
    expect(body.conversations).toHaveLength(2);
    for (const created of [empty, selfOnly]) {
      const item = body.conversations.find((c) => c.id === created.conversationId);
      expect(item).toBeDefined();
      expect(item!.kind).toBe("group");
      expect(item!.role).toBe("owner");
      expect(item!.members).toEqual([alice.account]);
      expect(item!.topicId).toBe(created.topicId);
      expect(item!.name).toBeNull();
      expect(item!.createdAt).toMatch(ISO);
      expect(item!.updatedAt).toMatch(ISO);
      expect(item!.updatedAt).toBe(item!.createdAt);
    }
  });

  it("lists multi-member groups and DMs with accurate role and sorted members", async () => {
    const alice = await session();
    const bob = await session();
    const carol = await session();
    const group = await createGroup(alice, { members: [carol.account, bob.account] });
    const dmRes = await call(bob, "POST", "/v1/dms", { peer: alice.account });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    const expectedMembers = [alice.account, bob.account, carol.account].sort((a, b) =>
      BigInt(a.slice(4)) < BigInt(b.slice(4)) ? -1 : 1,
    );

    const aliceList = await list(alice);
    const aliceGroup = aliceList.conversations.find((c) => c.id === group.conversationId)!;
    expect(aliceGroup.kind).toBe("group");
    expect(aliceGroup.role).toBe("owner");
    expect(aliceGroup.members).toEqual(expectedMembers);
    const aliceDm = aliceList.conversations.find((c) => c.id === dm.conversationId)!;
    expect(aliceDm.kind).toBe("dm");
    expect(aliceDm.role).toBe("member");
    expect(aliceDm.topicId).toBe(dm.topicId);
    expect(aliceDm.members).toEqual(
      [alice.account, bob.account].sort((a, b) => (BigInt(a.slice(4)) < BigInt(b.slice(4)) ? -1 : 1)),
    );

    const bobList = await list(bob);
    expect(bobList.conversations.find((c) => c.id === group.conversationId)!.role).toBe("member");
    expect(bobList.conversations.find((c) => c.id === dm.conversationId)!.role).toBe("owner");

    const carolList = await list(carol);
    expect(carolList.conversations.map((c) => c.id)).toEqual([group.conversationId]);
  });

  it("never shows a non-member another account's groups or DMs (BOLA)", async () => {
    const alice = await session();
    const bob = await session();
    const mallory = await session();
    await createGroup(alice, { members: [] });
    await createGroup(alice, { members: [bob.account] });
    const dmRes = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dmRes.statusCode).toBe(200);

    expect((await list(alice)).conversations).toHaveLength(3);
    expect((await list(bob)).conversations).toHaveLength(2);
    expect(await list(mallory)).toEqual({ conversations: [] });
  });

  it("stops listing a conversation after the member is removed from the ACL", async () => {
    const alice = await session();
    const bob = await session();
    const group = await createGroup(alice, { members: [bob.account] });
    expect((await list(bob)).conversations.map((c) => c.id)).toEqual([group.conversationId]);

    const removed = await call(alice, "PUT", `/v1/conversations/${group.conversationId}/acl`, {
      add: [],
      remove: [bob.account],
      sig: "c2ln",
    });
    expect(removed.statusCode).toBe(200);

    expect(await list(bob)).toEqual({ conversations: [] });
    const aliceItem = (await list(alice)).conversations.find((c) => c.id === group.conversationId)!;
    expect(aliceItem.members).toEqual([alice.account]);
  });

  it("uses the latest message time as updatedAt and orders newest-updated first", async () => {
    const alice = await session();
    const first = await createGroup(alice, { members: [] });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await createGroup(alice, { members: [] });

    let body = await list(alice);
    expect(body.conversations.map((c) => c.id)).toEqual([second.conversationId, first.conversationId]);

    await new Promise((resolve) => setTimeout(resolve, 15));
    const posted = await api().app.inject({
      method: "POST",
      url: `/v1/topics/${first.topicId}/messages`,
      headers: { authorization: `Bearer ${alice.access}` },
      payload: { envelope: mlsAppEnvelope() },
    });
    expect(posted.statusCode).toBe(200);
    // The fake relay (used in tests) stamps messages with a fixed 2023 consensus
    // time; rewrite it to "now" so it behaves like the Postgres relay in prod.
    const ms = Date.now();
    const nowTs = String(Math.floor(ms / 1000)) + "." + String(ms % 1000).padStart(3, "0") + "000000";
    await api().sql`UPDATE hcs_cache SET consensus_ts = ${nowTs} WHERE topic_id = ${first.topicId}`;

    body = await list(alice);
    expect(body.conversations.map((c) => c.id)).toEqual([first.conversationId, second.conversationId]);
    const bumped = body.conversations[0]!;
    expect(Date.parse(bumped.updatedAt)).toBeGreaterThan(Date.parse(bumped.createdAt));
    expect(body.conversations[1]!.updatedAt).toBe(body.conversations[1]!.createdAt);
  });

  it("stores and returns sanitized group names on create and rename with role authz", async () => {
    const alice = await session();
    const bob = await session();
    const mallory = await session();

    // Create named group with control chars, bidi override, and extra spaces.
    const created = await createGroup(alice, {
      name: "  Founders\u202E\n\t  chat  ",
      members: [bob.account],
    });

    const aliceList = await list(alice);
    const aliceGroup = aliceList.conversations.find((c) => c.id === created.conversationId)!;
    expect(aliceGroup.name).toBe("Founders chat");
    expect(aliceGroup.messageCount).toBe(0);
    expect(aliceGroup.lastMessageAt).toBeNull();

    // Member sees the group name.
    const bobList = await list(bob);
    expect(bobList.conversations.find((c) => c.id === created.conversationId)!.name).toBe(
      "Founders chat",
    );

    // Non-member (BOLA) cannot see or rename the group.
    const malloryList = await list(mallory);
    expect(malloryList.conversations.find((c) => c.id === created.conversationId)).toBeUndefined();
    const malloryPatch = await call(mallory, "PATCH", `/v1/conversations/${created.conversationId}`, {
      name: "Pwned",
    });
    expect(malloryPatch.statusCode).toBe(403);

    // Regular member cannot rename the group.
    const bobPatch = await call(bob, "PATCH", `/v1/conversations/${created.conversationId}`, {
      name: "Bob Rename",
    });
    expect(bobPatch.statusCode).toBe(403);

    // Owner can rename the group; sanitization applies.
    const ownerPatch = await call(alice, "PATCH", `/v1/conversations/${created.conversationId}`, {
      name: "  Core\tFounders\u200F  ",
    });
    expect(ownerPatch.statusCode).toBe(200);
    expect(ownerPatch.json()).toEqual({
      conversationId: created.conversationId,
      name: "Core Founders",
    });

    const bobAfter = await list(bob);
    expect(bobAfter.conversations.find((c) => c.id === created.conversationId)!.name).toBe(
      "Core Founders",
    );

    // Empty/control-only rename and >100 char rename are rejected with 400.
    const emptyPatch = await call(alice, "PATCH", `/v1/conversations/${created.conversationId}`, {
      name: "   \n\t  ",
    });
    expect(emptyPatch.statusCode).toBe(400);

    const longPatch = await call(alice, "PATCH", `/v1/conversations/${created.conversationId}`, {
      name: "a".repeat(101),
    });
    expect(longPatch.statusCode).toBe(400);

    // Creating a group with >100 char name is rejected with 400.
    const longCreate = await call(alice, "POST", "/v1/groups", {
      name: "b".repeat(101),
      members: [],
    });
    expect(longCreate.statusCode).toBe(400);

    // Renaming a DM is rejected with 400.
    const dmRes = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };
    const dmPatch = await call(alice, "PATCH", `/v1/conversations/${dm.conversationId}`, {
      name: "Not allowed",
    });
    expect(dmPatch.statusCode).toBe(400);
  });

  it("reports messageCount and lastMessageAt for DMs with server-side messages", async () => {
    const alice = await session();
    const bob = await session();
    const dmRes = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    let bobList = await list(bob);
    let bobDm = bobList.conversations.find((c) => c.id === dm.conversationId)!;
    expect(bobDm.messageCount).toBe(0);
    expect(bobDm.lastMessageAt).toBeNull();

    // Submit two messages to the DM topic.
    for (let i = 0; i < 2; i++) {
      const post = await call(alice, "POST", `/v1/topics/${dm.topicId}/messages`, {
        envelope: mlsAppEnvelope(),
      });
      expect(post.statusCode).toBe(200);
    }

    bobList = await list(bob);
    bobDm = bobList.conversations.find((c) => c.id === dm.conversationId)!;
    expect(bobDm.messageCount).toBe(2);
    expect(bobDm.lastMessageAt).toMatch(ISO);
  });

  it("never creates phantom 1-member group rows on repeated self-chat POST /v1/topics", async () => {
    const alice = await session();
    const first = await call(alice, "POST", "/v1/topics", {
      kind: "conversation",
      members: [alice.account],
    });
    expect(first.statusCode).toBe(200);
    const second = await call(alice, "POST", "/v1/topics", {
      kind: "conversation",
      members: [alice.account],
    });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { topicId: string }).topicId).toBe(
      (first.json() as { topicId: string }).topicId,
    );

    const listed = await list(alice);
    expect(listed.conversations).toHaveLength(1);
    expect(listed.conversations[0]!.kind).toBe("dm");
    expect(listed.conversations[0]!.members).toEqual([alice.account]);
  });

  it("rate limits listing per account", async () => {
    const alice = await session();
    let limited = false;
    for (let i = 0; i < 121; i++) {
      const res = await call(alice, "GET", "/v1/conversations");
      if (res.statusCode === 429) {
        limited = true;
        break;
      }
    }
    expect(limited).toBe(true);
  });
});
