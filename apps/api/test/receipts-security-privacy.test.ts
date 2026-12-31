import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface User {
  account: string;
  access: string;
}
interface Socket {
  ws: WebSocket;
  frames: Record<string, unknown>[];
}

function envelope(): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: new Uint8Array([1, 2, 3, 4]),
    }),
  );
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for websocket frame");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("receipt revocation, concurrency and read-receipt privacy", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let baseUrl: string;
  let sockets: Socket[];
  let seq: number;

  beforeEach(async () => {
    ctx = await setupApi();
    baseUrl = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    sockets = [];
    seq = 51000;
  });

  afterEach(async () => {
    for (const s of sockets) s.ws.close();
    await ctx.app.close();
    await ctx.sql.end();
  });

  async function user(): Promise<User> {
    seq += 1;
    const account = `0.0.${seq}`;
    const tokens = await issueAccess(ctx, account, generateDevice());
    return { account, access: tokens.access };
  }

  function call(u: User, method: Method, url: string, payload?: unknown) {
    return ctx.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${u.access}` },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  async function connect(u: User, topics: string[]): Promise<Socket> {
    const ticket = (await call(u, "POST", "/v1/ws/ticket")).json() as { ticket: string };
    const ws = new WebSocket(
      `${baseUrl.replace(/^http/, "ws")}/v1/ws?ticket=${encodeURIComponent(ticket.ticket)}`,
    );
    const socket: Socket = { ws, frames: [] };
    sockets.push(socket);
    ws.addEventListener("message", (ev) => {
      socket.frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (ev) => reject(ev), { once: true });
    });
    ws.send(JSON.stringify({ sub: topics }));
    await until(() => socket.frames.some((f) => f.type === "sub"));
    socket.frames.length = 0;
    return socket;
  }

  async function send(u: User, topicId: string): Promise<number> {
    const res = await call(u, "POST", `/v1/topics/${topicId}/messages`, { envelope: envelope() });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { lastSeq: number }).lastSeq;
  }

  async function receiptRows(account: string) {
    return ctx.sql`SELECT conversation_id, delivered_seq, seen_seq, opaque_marker, updated_at
      FROM conversation_receipts WHERE account = ${account}`;
  }

  it.each(["leave", "kick"] as const)(
    "purges receipts and unsubscribes sockets on community %s",
    async (action) => {
      const owner = await user();
      const member = await user();
      const community = (await call(owner, "POST", "/v1/servers", { name: "Receipts" })).json() as {
        id: string;
        announcementsConversationId: string;
        generalConversationId: string;
        groups: Array<{ id: string; topicId: string }>;
      };
      const attachedRes = await call(owner, "POST", "/v1/groups", {
        name: "Attached",
        members: [member.account],
      });
      expect(attachedRes.statusCode, attachedRes.body).toBe(200);
      const attached = attachedRes.json() as { conversationId: string; topicId: string };
      const attach = await call(
        owner,
        "POST",
        `/v1/servers/${community.id}/groups/${attached.conversationId}`,
      );
      expect([200, 204], attach.body).toContain(attach.statusCode);

      const code = (
        (await call(owner, "POST", `/v1/servers/${community.id}/invites`)).json() as {
          code: string;
        }
      ).code;
      const join = await call(member, "POST", `/v1/invites/${code}/join`);
      expect(join.statusCode, join.body).toBe(200);
      await ctx.sql`INSERT INTO acl (conversation_id, account, role)
        VALUES (${community.generalConversationId}, ${member.account}, 'member')
        ON CONFLICT DO NOTHING`;

      const conversations = [
        ...community.groups.map((g) => ({ id: g.id, topicId: g.topicId })),
        { id: attached.conversationId, topicId: attached.topicId },
      ];
      for (const c of conversations) {
        const head = await send(owner, c.topicId);
        const ack = await call(member, "POST", `/v1/conversations/${c.id}/receipts`, {
          seenSeq: head,
        });
        expect(ack.statusCode, ack.body).toBe(200);
      }
      expect(await receiptRows(member.account)).toHaveLength(3);

      // A separate conversation proves the socket itself stays open and receives ordered frames.
      const control = (await call(owner, "POST", "/v1/dms", { peer: member.account })).json() as {
        conversationId: string;
        topicId: string;
      };
      const controlSeq = await send(owner, control.topicId);
      const memberAck = await call(
        member,
        "POST",
        `/v1/conversations/${control.conversationId}/receipts`,
        {
          deliveredSeq: controlSeq,
        },
      );
      expect(memberAck.statusCode).toBe(200);

      const memberSocket = await connect(member, [
        ...conversations.map((c) => c.topicId),
        control.topicId,
      ]);

      const revoked =
        action === "leave"
          ? await call(member, "POST", `/v1/servers/${community.id}/leave`)
          : await call(owner, "DELETE", `/v1/servers/${community.id}/members/${member.account}`);
      expect(revoked.statusCode, revoked.body).toBe(204);

      const remaining = await receiptRows(member.account);
      expect(remaining.map((r) => r.conversation_id)).toEqual([control.conversationId]);

      for (const c of conversations) {
        const head = await send(owner, c.topicId);
        const ack = await call(owner, "POST", `/v1/conversations/${c.id}/receipts`, {
          seenSeq: head,
        });
        expect(ack.statusCode, ack.body).toBe(200);
      }
      await send(owner, control.topicId);
      await until(() => memberSocket.frames.some((f) => f.topicId === control.topicId));
      expect(
        memberSocket.frames.filter(
          (f) => (f.type === "msg" || f.type === "receipt") && f.topicId !== control.topicId,
        ),
      ).toEqual([]);

      const rejoin = await call(member, "POST", `/v1/invites/${code}/join`);
      expect(rejoin.statusCode, rejoin.body).toBe(200);
      const after = await call(
        member,
        "GET",
        `/v1/conversations/${community.announcementsConversationId}/receipts`,
      );
      expect(after.statusCode, after.body).toBe(200);
      const list = (after.json() as { receipts: Array<{ account: string }> }).receipts;
      expect(list.map((r) => r.account)).toEqual([owner.account]);
      expect((await receiptRows(member.account)).map((r) => r.conversation_id)).toEqual([
        control.conversationId,
      ]);
    },
  );

  it.each(["leave", "kick"] as const)(
    "detaches attached groups owned by the departing account on community %s",
    async (action) => {
      const communityOwner = await user();
      const member = await user();
      const other = await user();
      const community = (
        await call(communityOwner, "POST", "/v1/servers", { name: "Owned groups" })
      ).json() as {
        id: string;
        groups: Array<{ id: string; topicId: string }>;
      };
      const code = (
        (await call(communityOwner, "POST", `/v1/servers/${community.id}/invites`)).json() as {
          code: string;
        }
      ).code;
      expect((await call(member, "POST", `/v1/invites/${code}/join`)).statusCode).toBe(200);

      async function attach(owner: User, members: User[], name: string) {
        const created = await call(owner, "POST", "/v1/groups", {
          name,
          members: members.map((m) => m.account),
        });
        expect(created.statusCode, created.body).toBe(200);
        const group = created.json() as { conversationId: string; topicId: string };
        const attached = await call(
          owner,
          "POST",
          `/v1/servers/${community.id}/groups/${group.conversationId}`,
        );
        expect([200, 204], attached.body).toContain(attached.statusCode);
        return group;
      }

      // Only community admins can attach groups; demote the member again before leaving.
      const roleUrl = `/v1/servers/${community.id}/members/${member.account}/role`;
      expect((await call(communityOwner, "PUT", roleUrl, { role: "admin" })).statusCode).toBe(204);
      const owned = await attach(member, [other], "Owned by departing member");
      expect((await call(communityOwner, "PUT", roleUrl, { role: "member" })).statusCode).toBe(204);
      const notOwned = await attach(communityOwner, [member, other], "Owned by community owner");
      await ctx.sql`INSERT INTO channels (id, server_id, name, conversation_id, is_private)
        VALUES ('owned-group-channel', ${community.id}, 'Owned', ${owned.conversationId}, false)`;
      await ctx.sql`UPDATE conversations SET channel_id = 'owned-group-channel'
        WHERE id = ${owned.conversationId}`;

      const all = [
        ...community.groups.map((g) => ({ conversationId: g.id, topicId: g.topicId })),
        owned,
        notOwned,
      ];
      for (const g of community.groups) {
        await ctx.sql`INSERT INTO acl (conversation_id, account, role)
          VALUES (${g.id}, ${member.account}, 'member') ON CONFLICT DO NOTHING`;
      }
      for (const g of all) {
        const sender = g.conversationId === owned.conversationId ? other : communityOwner;
        const head = await send(sender, g.topicId);
        const ack = await call(member, "POST", `/v1/conversations/${g.conversationId}/receipts`, {
          seenSeq: head,
        });
        expect(ack.statusCode, ack.body).toBe(200);
      }
      const otherHead = await send(other, owned.topicId);
      expect(
        (
          await call(other, "POST", `/v1/conversations/${owned.conversationId}/receipts`, {
            deliveredSeq: otherHead,
          })
        ).statusCode,
      ).toBe(200);

      const aclBefore = await ctx.sql`SELECT account, role FROM acl
        WHERE conversation_id = ${owned.conversationId} ORDER BY account`;
      const receiptsBefore = (await receiptRows(member.account)).filter(
        (r) => r.conversation_id === owned.conversationId,
      );
      const otherReceiptsBefore = await receiptRows(other.account);
      expect(receiptsBefore).toHaveLength(1);

      const memberSocket = await connect(
        member,
        all.map((g) => g.topicId),
      );
      const otherSocket = await connect(other, [owned.topicId]);

      const res =
        action === "leave"
          ? await call(member, "POST", `/v1/servers/${community.id}/leave`)
          : await call(
              communityOwner,
              "DELETE",
              `/v1/servers/${community.id}/members/${member.account}`,
            );
      expect(res.statusCode, res.body).toBe(204);

      const [detached] = await ctx.sql`SELECT server_id, channel_id FROM conversations
        WHERE id = ${owned.conversationId}`;
      expect(detached).toMatchObject({ server_id: null, channel_id: null });
      const aclAfter = await ctx.sql`SELECT account, role FROM acl
        WHERE conversation_id = ${owned.conversationId} ORDER BY account`;
      expect([...aclAfter]).toEqual([...aclBefore]);
      expect(aclAfter.find((r) => r.account === member.account)?.role).toBe("owner");
      expect([...(await receiptRows(member.account))]).toEqual([...receiptsBefore]);
      expect([...(await receiptRows(other.account))]).toEqual([...otherReceiptsBefore]);

      const remainingAcl = await ctx.sql`SELECT conversation_id FROM acl
        WHERE account = ${member.account}`;
      expect(remainingAcl.map((r) => r.conversation_id)).toEqual([owned.conversationId]);
      for (const g of all.filter((g) => g.conversationId !== owned.conversationId)) {
        expect((await call(member, "GET", `/v1/topics/${g.topicId}/messages`)).statusCode).toBe(
          403,
        );
      }

      // Every revoked conversation loses later frames; the detached group keeps delivering them.
      for (const g of all.filter((g) => g.conversationId !== owned.conversationId)) {
        const head = await send(communityOwner, g.topicId);
        expect(
          (
            await call(communityOwner, "POST", `/v1/conversations/${g.conversationId}/receipts`, {
              deliveredSeq: head,
            })
          ).statusCode,
        ).toBe(200);
      }

      const listed = await call(other, "GET", "/v1/conversations");
      expect(listed.statusCode).toBe(200);
      expect(
        (
          listed.json() as { conversations: Array<{ id: string; serverId: string | null }> }
        ).conversations.find((c) => c.id === owned.conversationId),
      ).toMatchObject({ id: owned.conversationId, serverId: null });
      expect((await call(other, "GET", `/v1/topics/${owned.topicId}/messages`)).statusCode).toBe(
        200,
      );

      const next = await send(other, owned.topicId);
      expect(
        (
          await call(other, "POST", `/v1/conversations/${owned.conversationId}/receipts`, {
            seenSeq: next,
          })
        ).statusCode,
      ).toBe(200);
      await until(
        () =>
          memberSocket.frames.some((f) => f.type === "receipt" && f.topicId === owned.topicId) &&
          otherSocket.frames.some((f) => f.type === "receipt" && f.topicId === owned.topicId),
      );
      expect(memberSocket.frames.some((f) => f.type === "msg" && f.topicId === owned.topicId)).toBe(
        true,
      );
      expect(
        memberSocket.frames.filter(
          (f) => (f.type === "msg" || f.type === "receipt") && f.topicId !== owned.topicId,
        ),
      ).toEqual([]);
      expect(otherSocket.frames.some((f) => f.type === "msg" && f.topicId === owned.topicId)).toBe(
        true,
      );
    },
  );

  it("unsubscribes every member from Announcements when the community is deleted", async () => {
    const owner = await user();
    const community = (await call(owner, "POST", "/v1/servers", { name: "Delete" })).json() as {
      id: string;
      announcementsConversationId: string;
      groups: Array<{ id: string; topicId: string; isAnnouncement: boolean }>;
    };
    const ann = community.groups.find((g) => g.isAnnouncement)!;
    const head = await send(owner, ann.topicId);
    expect(
      (await call(owner, "POST", `/v1/conversations/${ann.id}/receipts`, { seenSeq: head }))
        .statusCode,
    ).toBe(200);
    const socket = await connect(owner, [ann.topicId]);
    expect((await call(owner, "DELETE", `/v1/servers/${community.id}`)).statusCode).toBe(204);
    expect(await receiptRows(owner.account)).toHaveLength(0);

    const other = await user();
    const dm = (await call(owner, "POST", "/v1/dms", { peer: other.account })).json() as {
      topicId: string;
    };
    ctx.runtime.hub.publishDir({ type: "dir", account: other.account });
    await until(() => socket.frames.some((f) => f.type === "dir"));
    socket.ws.send(JSON.stringify({ sub: [ann.topicId] }));
    await until(() => socket.frames.some((f) => "error" in f));

    socket.ws.send(JSON.stringify({ sub: [dm.topicId] }));
    await until(() => socket.frames.some((f) => f.type === "sub"));
    ctx.runtime.hub.publishMsg({
      type: "msg",
      topicId: ann.topicId,
      firstSeq: 1,
      lastSeq: 1,
      consensusTimestamp: "1.000000000",
      payload: envelope(),
    });
    await send(other, dm.topicId);
    await until(() => socket.frames.some((f) => f.type === "msg" && f.topicId === dm.topicId));
    expect(socket.frames.filter((f) => f.type === "msg" && f.topicId === ann.topicId)).toEqual([]);
  });

  it("leaves no orphan receipt across 40 concurrent receipt writes and ACL removals", async () => {
    const owner = await user();
    const member = await user();
    const group = (
      await call(owner, "POST", "/v1/groups", { name: "Race", members: [member.account] })
    ).json() as { conversationId: string; topicId: string };
    const head = await send(owner, group.topicId);

    for (let i = 0; i < 40; i++) {
      rateLimiter.reset();
      if (i > 0) {
        await ctx.sql`INSERT INTO acl (conversation_id, account, role)
          VALUES (${group.conversationId}, ${member.account}, 'member') ON CONFLICT DO NOTHING`;
      }
      const post = () =>
        call(member, "POST", `/v1/conversations/${group.conversationId}/receipts`, {
          seenSeq: head,
        });
      const remove = () =>
        call(owner, "PUT", `/v1/conversations/${group.conversationId}/acl`, {
          add: [],
          remove: [member.account],
          sig: "c2ln",
        });
      let posted: Awaited<ReturnType<typeof post>>;
      let removed: Awaited<ReturnType<typeof remove>>;
      if (i % 2 === 0) {
        [posted, removed] = await Promise.all([post(), remove()]);
      } else {
        const removal = remove();
        posted = await post();
        removed = await removal;
      }
      expect([200, 404], posted.body).toContain(posted.statusCode);
      expect(removed.statusCode, removed.body).toBe(200);
      expect(await receiptRows(member.account)).toHaveLength(0);
    }

    await ctx.sql`INSERT INTO acl (conversation_id, account, role)
      VALUES (${group.conversationId}, ${member.account}, 'member')`;
    const listed = await call(owner, "GET", `/v1/conversations/${group.conversationId}/receipts`);
    expect((listed.json() as { receipts: unknown[] }).receipts).toEqual([]);
  }, 30_000);

  it("rejects receipts past the head and enforces database constraints", async () => {
    const owner = await user();
    const member = await user();
    const dm = (await call(owner, "POST", "/v1/dms", { peer: member.account })).json() as {
      conversationId: string;
      topicId: string;
    };
    const url = `/v1/conversations/${dm.conversationId}/receipts`;
    expect((await call(member, "POST", url, { seenSeq: 1 })).statusCode).toBe(400);
    const head = await send(owner, dm.topicId);
    expect((await call(member, "POST", url, { deliveredSeq: head + 1 })).statusCode).toBe(400);
    expect((await call(member, "POST", url, { seenSeq: head + 1 })).statusCode).toBe(400);
    expect(await receiptRows(member.account)).toHaveLength(0);
    expect((await call(member, "POST", url, { deliveredSeq: head })).statusCode).toBe(200);

    await expect(
      Promise.resolve(
        ctx.sql`UPDATE conversation_receipts SET seen_seq = delivered_seq + 1
          WHERE account = ${member.account}`,
      ),
    ).rejects.toThrow();
    await expect(
      Promise.resolve(
        ctx.sql`UPDATE conversation_receipts SET opaque_marker = ${"A".repeat(513)}
          WHERE account = ${member.account}`,
      ),
    ).rejects.toThrow();
  });

  it("enforces reciprocal read-receipt privacy and truncates timestamps to the minute", async () => {
    const alice = await user();
    const bob = await user();
    const dm = (await call(alice, "POST", "/v1/dms", { peer: bob.account })).json() as {
      conversationId: string;
      topicId: string;
    };
    const first = await send(alice, dm.topicId);
    const second = await send(alice, dm.topicId);
    const url = `/v1/conversations/${dm.conversationId}/receipts`;
    const settings = "/v1/me/settings/read-receipts";
    const marker = encodeBase64Url(new TextEncoder().encode("private-read-marker"));

    expect((await ctx.app.inject({ method: "GET", url: settings })).statusCode).toBe(401);
    expect((await call(alice, "GET", settings)).json()).toEqual({ readReceipts: true });
    expect((await call(bob, "PATCH", settings, { readReceipts: "no" })).statusCode).toBe(400);

    const bobSocket = await connect(bob, [dm.topicId]);
    const aliceSocket = await connect(alice, [dm.topicId]);

    const initial = await call(bob, "POST", url, { seenSeq: first, opaqueMarker: marker });
    expect(initial.statusCode, initial.body).toBe(200);
    expect(
      (await call(alice, "POST", url, { seenSeq: first, opaqueMarker: marker })).statusCode,
    ).toBe(200);

    const off = await call(bob, "PATCH", settings, { readReceipts: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toEqual({ readReceipts: false });
    expect((await call(bob, "GET", settings)).json()).toEqual({ readReceipts: false });

    let stored = (await receiptRows(bob.account))[0]!;
    expect(Number(stored.delivered_seq)).toBe(first);
    expect(stored.seen_seq).toBeNull();
    expect(stored.opaque_marker).toBeNull();

    aliceSocket.frames.length = 0;
    const ignored = await call(bob, "POST", url, {
      seenSeq: Number.MAX_SAFE_INTEGER,
      opaqueMarker: marker,
    });
    expect(ignored.statusCode, ignored.body).toBe(200);
    expect(ignored.json()).toMatchObject({ receipt: { deliveredSeq: first, seenSeq: null } });
    stored = (await receiptRows(bob.account))[0]!;
    expect(Number(stored.delivered_seq)).toBe(first);
    expect(stored.seen_seq).toBeNull();

    const delivered = await call(bob, "POST", url, {
      deliveredSeq: second,
      seenSeq: second,
      opaqueMarker: marker,
    });
    expect(delivered.statusCode, delivered.body).toBe(200);
    stored = (await receiptRows(bob.account))[0]!;
    expect(Number(stored.delivered_seq)).toBe(second);
    expect(stored.seen_seq).toBeNull();
    expect(stored.opaque_marker).toBeNull();

    await until(() => aliceSocket.frames.some((f) => f.type === "receipt"));
    const aliceEvents = aliceSocket.frames.filter((f) => f.type === "receipt");
    expect(aliceEvents).toHaveLength(1);
    expect(aliceEvents[0]).toMatchObject({
      account: bob.account,
      deliveredSeq: second,
      seenSeq: null,
    });
    expect(aliceEvents[0]).not.toHaveProperty("opaqueMarker");

    // The disabled account still receives delivery state, but no seen information.
    bobSocket.frames.length = 0;
    const aliceDelivered = await call(alice, "POST", url, { deliveredSeq: second });
    expect(aliceDelivered.statusCode).toBe(200);
    await until(() => bobSocket.frames.some((f) => f.type === "receipt"));
    const bobEvent = bobSocket.frames.find((f) => f.type === "receipt")!;
    expect(bobEvent).toMatchObject({
      account: alice.account,
      deliveredSeq: second,
      seenSeq: null,
    });
    expect(bobEvent).not.toHaveProperty("opaqueMarker");

    // A newly connected socket must also respect the stored preference.
    const bobSecondSocket = await connect(bob, [dm.topicId]);
    expect((await call(alice, "POST", url, { seenSeq: second })).statusCode).toBe(200);
    await until(() => bobSecondSocket.frames.some((f) => f.type === "receipt"));
    expect(bobSecondSocket.frames.find((f) => f.type === "receipt")).toMatchObject({
      seenSeq: null,
    });

    type Listed = {
      receipts: Array<{
        account: string;
        deliveredSeq: number;
        seenSeq: number | null;
        opaqueMarker?: string;
        updatedAt: string;
      }>;
    };
    const bobView = (await call(bob, "GET", url)).json() as Listed;
    expect(bobView.receipts).toHaveLength(2);
    for (const r of bobView.receipts) {
      expect(r.deliveredSeq).toBe(second);
      expect(r.seenSeq).toBeNull();
      expect(r).not.toHaveProperty("opaqueMarker");
    }
    const aliceView = (await call(alice, "GET", url)).json() as Listed;
    expect(aliceView.receipts.find((r) => r.account === bob.account)).toMatchObject({
      deliveredSeq: second,
      seenSeq: null,
    });

    // Legacy or otherwise untruncated stored values are rounded down on output too.
    await ctx.sql`UPDATE conversation_receipts
      SET updated_at = '2026-12-31T12:34:56.789Z'
      WHERE account = ${alice.account}`;
    const legacy = (await call(bob, "GET", url)).json() as Listed;
    expect(legacy.receipts.find((r) => r.account === alice.account)?.updatedAt).toBe(
      "2026-12-31T12:34:00.000Z",
    );

    const on = await call(bob, "PATCH", settings, { readReceipts: true });
    expect(on.json()).toEqual({ readReceipts: true });
    expect((await call(bob, "GET", settings)).json()).toEqual({ readReceipts: true });
    const restoredView = (await call(alice, "GET", url)).json() as Listed;
    expect(restoredView.receipts.find((r) => r.account === bob.account)?.seenSeq).toBeNull();

    aliceSocket.frames.length = 0;
    const seenAgain = await call(bob, "POST", url, { seenSeq: second });
    expect(seenAgain.statusCode, seenAgain.body).toBe(200);
    const seenTime = (seenAgain.json() as { receipt: { updatedAt: string } }).receipt.updatedAt;
    expect(seenTime).toMatch(/:00.000Z$/);
    await until(() => aliceSocket.frames.some((f) => f.type === "receipt"));
    const event = aliceSocket.frames.find((f) => f.type === "receipt")!;
    expect(event).toMatchObject({ seenSeq: second });
    expect(String(event.updatedAt)).toMatch(/:00.000Z$/);

    const saved = (await receiptRows(bob.account))[0]!;
    const savedDate = new Date(saved.updated_at as string | Date);
    expect(savedDate.getTime() % 60_000).toBe(0);
    const finalView = (await call(alice, "GET", url)).json() as Listed;
    expect(finalView.receipts.find((r) => r.account === bob.account)?.seenSeq).toBe(second);
  });

  it("rate-limits receipt reads and read-receipt settings", async () => {
    const alice = await user();
    const bob = await user();
    const dm = (await call(alice, "POST", "/v1/dms", { peer: bob.account })).json() as {
      conversationId: string;
    };
    const url = `/v1/conversations/${dm.conversationId}/receipts`;
    rateLimiter.reset();
    for (let i = 0; i < 120; i++) {
      expect((await call(alice, "GET", url)).statusCode).toBe(200);
    }
    expect((await call(alice, "GET", url)).statusCode).toBe(429);

    rateLimiter.reset();
    for (let i = 0; i < 60; i++) {
      expect((await call(alice, "GET", "/v1/me/settings/read-receipts")).statusCode).toBe(200);
    }
    expect(
      (await call(alice, "PATCH", "/v1/me/settings/read-receipts", { readReceipts: false }))
        .statusCode,
    ).toBe(429);
  });
});
