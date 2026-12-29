import { and, eq } from "drizzle-orm";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConversationsListResponseSchema } from "@gram/api-client";
import { acl, conversations } from "../src/db/schema.js";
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
      body: new Uint8Array([9, 8, 7, 6]),
    }),
  );
}

describe("conversation authz & cross-account isolation", () => {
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
    method: "GET" | "POST" | "PUT",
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

  async function list(who: Session) {
    const res = await call(who, "GET", "/v1/conversations");
    expect(res.statusCode).toBe(200);
    return ConversationsListResponseSchema.parse(res.json());
  }

  it("reuses a single kind=dm self-conversation on repeated POST /v1/topics { kind: 'conversation' } instead of creating phantom groups", async () => {
    const alice = await session();

    const first = await call(alice, "POST", "/v1/topics", {
      kind: "conversation",
      members: [alice.account],
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { topicId: string; conversationId: string; created: boolean };
    expect(firstBody.created).toBe(true);

    const second = await call(alice, "POST", "/v1/topics", {
      kind: "conversation",
      members: [alice.account],
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as { topicId: string; conversationId: string; created: boolean };
    expect(secondBody.created).toBe(false);
    expect(secondBody.conversationId).toBe(firstBody.conversationId);
    expect(secondBody.topicId).toBe(firstBody.topicId);

    const row = await api()
      .db.select()
      .from(conversations)
      .where(eq(conversations.id, firstBody.conversationId));
    expect(row[0]?.kind).toBe("dm");

    const listed = await list(alice);
    expect(listed.conversations).toHaveLength(1);
    expect(listed.conversations[0]?.kind).toBe("dm");
    expect(listed.conversations[0]?.members).toEqual([alice.account]);
  });

  it("prevents Mallory from listing, reading, writing, subscribing, modifying ACL, or creating invites on Alice's conversations", async () => {
    const alice = await session();
    const bob = await session();
    const mallory = await session();

    const dmRes = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    const groupRes = await call(alice, "POST", "/v1/groups", { members: [bob.account] });
    expect(groupRes.statusCode).toBe(200);
    const group = groupRes.json() as { conversationId: string; topicId: string };

    const soloRes = await call(alice, "POST", "/v1/groups", { members: [] });
    expect(soloRes.statusCode).toBe(200);
    const solo = soloRes.json() as { conversationId: string; topicId: string };

    // Mallory sees none of Alice's conversations.
    expect((await list(mallory)).conversations).toEqual([]);

    for (const target of [dm, group, solo]) {
      const readRes = await call(mallory, "GET", `/v1/topics/${target.topicId}/messages`);
      expect(readRes.statusCode).toBe(403);

      const writeRes = await call(mallory, "POST", `/v1/topics/${target.topicId}/messages`, {
        envelope: mlsAppEnvelope(),
      });
      expect(writeRes.statusCode).toBe(403);

      const aclRes = await call(mallory, "PUT", `/v1/conversations/${target.conversationId}/acl`, {
        add: [mallory.account],
        remove: [],
        sig: encodeBase64Url(new Uint8Array(64).fill(1)),
      });
      expect(aclRes.statusCode).toBe(403);

      const inviteRes = await call(mallory, "POST", "/v1/invites", {
        conversationId: target.conversationId,
      });
      expect(inviteRes.statusCode).toBe(403);
    }

    // Nonexistent conversation IDs return the same 403 on ACL and invite routes (no existence oracle).
    const nonexistentAcl = await call(mallory, "PUT", "/v1/conversations/nonexistent-conv-id/acl", {
      add: [mallory.account],
      remove: [],
      sig: encodeBase64Url(new Uint8Array(64).fill(1)),
    });
    expect(nonexistentAcl.statusCode).toBe(403);

    const nonexistentInvite = await call(mallory, "POST", "/v1/invites", {
      conversationId: "nonexistent-conv-id",
    });
    expect(nonexistentInvite.statusCode).toBe(403);

    // WebSocket subscribe rejects Mallory on Alice's group topic.
    await api().app.listen({ port: 0, host: "127.0.0.1" });
    const address = api().app.server.address();
    if (!address || typeof address === "string") throw new Error("no listen address");

    const ticketRes = await call(mallory, "POST", "/v1/ws/ticket");
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json() as { ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/v1/ws?ticket=${ticket}`);
    const wsReply = await new Promise<string>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ sub: [group.topicId] }));
      });
      ws.addEventListener("message", (event) => resolve(String(event.data)));
      ws.addEventListener("error", reject);
    });
    ws.close();
    expect(JSON.parse(wsReply)).toMatchObject({ error: { code: "FORBIDDEN" } });
  });

  it("revokes list, read, write, and ACL access immediately when a member is removed", async () => {
    const alice = await session();
    const bob = await session();

    const groupRes = await call(alice, "POST", "/v1/groups", { members: [bob.account] });
    expect(groupRes.statusCode).toBe(200);
    const group = groupRes.json() as { conversationId: string; topicId: string };

    // Bob initially has access.
    expect((await list(bob)).conversations.map((c) => c.id)).toContain(group.conversationId);
    const bobWriteOk = await call(bob, "POST", `/v1/topics/${group.topicId}/messages`, {
      envelope: mlsAppEnvelope(),
    });
    expect(bobWriteOk.statusCode).toBe(200);

    // Alice removes Bob.
    const removeRes = await call(alice, "PUT", `/v1/conversations/${group.conversationId}/acl`, {
      add: [],
      remove: [bob.account],
      sig: encodeBase64Url(new Uint8Array(64).fill(1)),
    });
    expect(removeRes.statusCode).toBe(200);

    // Bob loses listing, reading, writing, and ACL access.
    expect((await list(bob)).conversations.map((c) => c.id)).not.toContain(group.conversationId);
    expect((await call(bob, "GET", `/v1/topics/${group.topicId}/messages`)).statusCode).toBe(403);
    expect(
      (
        await call(bob, "POST", `/v1/topics/${group.topicId}/messages`, {
          envelope: mlsAppEnvelope(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(bob, "PUT", `/v1/conversations/${group.conversationId}/acl`, {
          add: [bob.account],
          remove: [],
          sig: encodeBase64Url(new Uint8Array(64).fill(1)),
        })
      ).statusCode,
    ).toBe(403);
  });

  it("denies POST /v1/dms when a removed member attempts to re-open an existing DM, and rejects channelId without serverId", async () => {
    const alice = await session();
    const bob = await session();

    const dmRes = await call(alice, "POST", "/v1/dms", { peer: bob.account });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    // Remove Bob from the DM ACL directly to simulate revocation.
    await api()
      .db.delete(acl)
      .where(and(eq(acl.conversationId, dm.conversationId), eq(acl.account, bob.account)));

    const reopen = await call(bob, "POST", "/v1/dms", { peer: alice.account });
    expect(reopen.statusCode).toBe(403);

    const badGroup = await call(alice, "POST", "/v1/groups", {
      members: [],
      channelId: "chan-orphan",
    });
    expect(badGroup.statusCode).toBe(400);
  });
});
