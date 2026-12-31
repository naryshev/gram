import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { eq } from "drizzle-orm";
import { serverMembers, servers } from "../src/db/schema.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";
import { rateLimiter } from "../src/rate-limit.js";

function makeAppEnvelope(seed: number): string {
  const bytes = encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.MLS_APP,
    offchain: false,
    body: new Uint8Array([seed & 0xff, (seed >> 8) & 0xff, 1, 2, 3, 4]),
  });
  return encodeBase64Url(bytes);
}

async function openWs(baseUrl: string, ticket: string): Promise<WebSocket> {
  const wsUrl = baseUrl.replace(/^http/, "ws") + `/v1/ws?ticket=${encodeURIComponent(ticket)}`;
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (ev) => reject(ev), { once: true });
  });
  return ws;
}

async function nextWsJson(ws: WebSocket, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for ws frame")), timeoutMs);
    ws.addEventListener(
      "message",
      (ev) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
      },
      { once: true },
    );
    ws.addEventListener(
      "error",
      (ev) => {
        clearTimeout(timer);
        reject(ev);
      },
      { once: true },
    );
  });
}

describe("realtime fanout, message receipts, and cross-device membership", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let baseUrl: string;

  beforeEach(async () => {
    ctx = await setupApi();
    baseUrl = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await ctx.app.close();
    await ctx.sql.end();
  });

  it("fans out messages and receipts over WS only to subscribed ACL members, with monotonic watermarks and opaque markers", async () => {
    const alice = "0.0.20001";
    const bob = "0.0.20002";
    const mallory = "0.0.20003";
    const aliceDev = generateDevice();
    const bobDev = generateDevice();
    const malloryDev = generateDevice();
    const aliceTok = await issueAccess(ctx, alice, aliceDev);
    const bobTok = await issueAccess(ctx, bob, bobDev);
    const malloryTok = await issueAccess(ctx, mallory, malloryDev);

    // Create DM between Alice and Bob
    const dmRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${aliceTok.access}` },
      payload: { peer: bob },
    });
    expect(dmRes.statusCode).toBe(200);
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    // Create a second group for batched WS subscribe test
    const grpRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${aliceTok.access}` },
      payload: { name: "Fast Squad", members: [bob] },
    });
    expect(grpRes.statusCode).toBe(200);
    const grp = grpRes.json() as { conversationId: string; topicId: string };

    // Open WS for Bob and Alice
    const [bobTicketRes, aliceTicketRes, malloryTicketRes] = await Promise.all([
      ctx.app.inject({ method: "POST", url: "/v1/ws/ticket", headers: { authorization: `Bearer ${bobTok.access}` } }),
      ctx.app.inject({ method: "POST", url: "/v1/ws/ticket", headers: { authorization: `Bearer ${aliceTok.access}` } }),
      ctx.app.inject({ method: "POST", url: "/v1/ws/ticket", headers: { authorization: `Bearer ${malloryTok.access}` } }),
    ]);
    const bobWs = await openWs(baseUrl, (bobTicketRes.json() as { ticket: string }).ticket);
    const aliceWs = await openWs(baseUrl, (aliceTicketRes.json() as { ticket: string }).ticket);
    const malloryWs = await openWs(baseUrl, (malloryTicketRes.json() as { ticket: string }).ticket);

    try {
      // Batched subscribe to both topics for Bob and Alice
      const bobSubP = nextWsJson(bobWs);
      bobWs.send(JSON.stringify({ sub: [dm.topicId, grp.topicId] }));
      expect(await bobSubP).toEqual({ type: "sub", topics: [dm.topicId, grp.topicId] });

      const aliceSubP = nextWsJson(aliceWs);
      aliceWs.send(JSON.stringify({ sub: [dm.topicId, grp.topicId] }));
      expect(await aliceSubP).toEqual({ type: "sub", topics: [dm.topicId, grp.topicId] });

      // Mallory cannot subscribe to DM topic
      const mallorySubP = nextWsJson(malloryWs);
      malloryWs.send(JSON.stringify({ sub: [dm.topicId] }));
      const mallorySub = await mallorySubP;
      expect((mallorySub.error as { code: string }).code).toBe("FORBIDDEN");

      // Alice sends a message; verify delivered: true and immediate WS fanout to Bob
      const bobMsgP = nextWsJson(bobWs);
      const aliceMsgP = nextWsJson(aliceWs);
      const env1 = makeAppEnvelope(1);
      const sendRes = await ctx.app.inject({
        method: "POST",
        url: `/v1/topics/${dm.topicId}/messages`,
        headers: {
          authorization: `Bearer ${aliceTok.access}`,
          "idempotency-key": "msg-fast-1",
        },
        payload: { envelope: env1 },
      });
      expect(sendRes.statusCode).toBe(200);
      const sent = sendRes.json() as { firstSeq: number; lastSeq: number; delivered?: boolean };
      expect(sent.delivered).toBe(true);
      expect(sent.firstSeq).toBeGreaterThanOrEqual(1);

      const bobMsg = await bobMsgP;
      expect(bobMsg.type).toBe("msg");
      expect(bobMsg.topicId).toBe(dm.topicId);
      expect(bobMsg.firstSeq).toBe(sent.firstSeq);
      expect(bobMsg.payload).toBe(env1);

      // Drain Alice's own WS copy of msg
      await aliceMsgP;

      // Store two more messages without extra WS frames so later receipts stay within the head.
      await ctx.sql`
        INSERT INTO hcs_cache (topic_id, sequence, consensus_ts, payload, initial_transaction_id, chunk_number, chunk_total)
        SELECT topic_id, sequence + n, consensus_ts, payload, initial_transaction_id || '-' || n, 1, 1
        FROM hcs_cache CROSS JOIN generate_series(1, 2) AS n
        WHERE topic_id = ${dm.topicId} AND sequence = ${sent.lastSeq}
      `;
      await ctx.sql`UPDATE relay_topics SET next_seq = next_seq + 2 WHERE topic_id = ${dm.topicId}`;

      // Bob acks deliveredSeq=1, then seenSeq=2 with opaqueMarker
      const aliceReceipt1P = nextWsJson(aliceWs);
      const ack1Res = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { deliveredSeq: 1 },
      });
      expect(ack1Res.statusCode).toBe(200);
      const ack1 = ack1Res.json() as { receipt: { deliveredSeq: number; seenSeq: number } };
      expect(ack1.receipt.deliveredSeq).toBe(1);
      expect(ack1.receipt.seenSeq).toBe(0);

      const aliceReceipt1 = await aliceReceipt1P;
      expect(aliceReceipt1.type).toBe("receipt");
      expect(aliceReceipt1.conversationId).toBe(dm.conversationId);
      expect(aliceReceipt1.account).toBe(bob);
      expect(aliceReceipt1.deliveredSeq).toBe(1);
      expect(aliceReceipt1.seenSeq).toBe(0);

      // Bob marks seenSeq=3 with opaqueMarker; deliveredSeq auto-advances to 3
      const opaque = encodeBase64Url(new TextEncoder().encode("encrypted-read-marker-v1"));
      const aliceReceipt2P = nextWsJson(aliceWs);
      const ack2Res = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { seenSeq: 3, opaqueMarker: opaque },
      });
      expect(ack2Res.statusCode).toBe(200);
      const ack2 = ack2Res.json() as {
        receipt: { deliveredSeq: number; seenSeq: number; opaqueMarker?: string };
      };
      expect(ack2.receipt.deliveredSeq).toBe(3);
      expect(ack2.receipt.seenSeq).toBe(3);
      expect(ack2.receipt.opaqueMarker).toBe(opaque);

      const aliceReceipt2 = await aliceReceipt2P;
      expect(aliceReceipt2.seenSeq).toBe(3);
      expect(aliceReceipt2.opaqueMarker).toBe(opaque);

      // Monotonicity: out-of-order smaller seq must NOT regress watermarks
      const ack3Res = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { deliveredSeq: 1, seenSeq: 1 },
      });
      expect(ack3Res.statusCode).toBe(200);
      const ack3 = ack3Res.json() as { receipt: { deliveredSeq: number; seenSeq: number } };
      expect(ack3.receipt.deliveredSeq).toBe(3);
      expect(ack3.receipt.seenSeq).toBe(3);

      // GET receipts returns Bob's receipt
      const listRes = await ctx.app.inject({
        method: "GET",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${aliceTok.access}` },
      });
      expect(listRes.statusCode).toBe(200);
      const listed = listRes.json() as { receipts: Array<{ account: string; seenSeq: number }> };
      expect(listed.receipts).toHaveLength(1);
      expect(listed.receipts[0]?.account).toBe(bob);
      expect(listed.receipts[0]?.seenSeq).toBe(3);

      // Identical 404 for non-member (Mallory) vs nonexistent conversation ID
      const [nonMemberGet, missingGet, nonMemberPost, missingPost] = await Promise.all([
        ctx.app.inject({
          method: "GET",
          url: `/v1/conversations/${dm.conversationId}/receipts`,
          headers: { authorization: `Bearer ${malloryTok.access}` },
        }),
        ctx.app.inject({
          method: "GET",
          url: "/v1/conversations/nonexistent-conv-id/receipts",
          headers: { authorization: `Bearer ${malloryTok.access}` },
        }),
        ctx.app.inject({
          method: "POST",
          url: `/v1/conversations/${dm.conversationId}/receipts`,
          headers: { authorization: `Bearer ${malloryTok.access}` },
          payload: { seenSeq: 1 },
        }),
        ctx.app.inject({
          method: "POST",
          url: "/v1/conversations/nonexistent-conv-id/receipts",
          headers: { authorization: `Bearer ${malloryTok.access}` },
          payload: { seenSeq: 1 },
        }),
      ]);
      expect(nonMemberGet.statusCode).toBe(404);
      expect(missingGet.statusCode).toBe(404);
      expect(nonMemberGet.json()).toEqual(missingGet.json());
      expect(nonMemberPost.statusCode).toBe(404);
      expect(missingPost.statusCode).toBe(404);
      expect(nonMemberPost.json()).toEqual(missingPost.json());

      // Validation errors: empty body and oversized opaqueMarker
      const emptyAck = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: {},
      });
      expect(emptyAck.statusCode).toBe(400);

      const bigMarkerAck = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { opaqueMarker: "A".repeat(600) },
      });
      expect(bigMarkerAck.statusCode).toBe(400);

      // ACL removal purges removed member's receipts and revokes access
      const grpAck = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${grp.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { deliveredSeq: 0 },
      });
      expect(grpAck.statusCode).toBe(200);

      const aclRemove = await ctx.app.inject({
        method: "PUT",
        url: `/v1/conversations/${grp.conversationId}/acl`,
        headers: { authorization: `Bearer ${aliceTok.access}` },
        payload: { add: [], remove: [bob], sig: "c2ln" },
      });
      expect(aclRemove.statusCode).toBe(200);

      const afterRemoveReceipts = await ctx.app.inject({
        method: "GET",
        url: `/v1/conversations/${grp.conversationId}/receipts`,
        headers: { authorization: `Bearer ${aliceTok.access}` },
      });
      expect(afterRemoveReceipts.statusCode).toBe(200);
      expect((afterRemoveReceipts.json() as { receipts: unknown[] }).receipts).toHaveLength(0);

      const removedBobPost = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${grp.conversationId}/receipts`,
        headers: { authorization: `Bearer ${bobTok.access}` },
        payload: { seenSeq: 5 },
      });
      expect(removedBobPost.statusCode).toBe(404);
    } finally {
      bobWs.close();
      aliceWs.close();
      malloryWs.close();
    }
  });

  it("rate-limits receipt acks per account/device", async () => {
    const alice = "0.0.20010";
    const bob = "0.0.20011";
    const aliceTok = await issueAccess(ctx, alice, generateDevice());
    await issueAccess(ctx, bob, generateDevice());

    const dmRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${aliceTok.access}` },
      payload: { peer: bob },
    });
    const dm = dmRes.json() as { conversationId: string };

    rateLimiter.reset();
    let status = 200;
    for (let i = 1; i <= 125; i++) {
      const res = await ctx.app.inject({
        method: "POST",
        url: `/v1/conversations/${dm.conversationId}/receipts`,
        headers: { authorization: `Bearer ${aliceTok.access}` },
        payload: { deliveredSeq: 0 },
      });
      status = res.statusCode;
      if (status === 429) break;
    }
    expect(status).toBe(429);
  });

  it("returns all DMs, groups, communities, Announcements, General, messages, and receipts to a freshly linked second device", async () => {
    const alice = "0.0.30001";
    const bob = "0.0.30002";
    const deviceA = generateDevice();
    const bobDev = generateDevice();
    const tokA = await issueAccess(ctx, alice, deviceA);
    await issueAccess(ctx, bob, bobDev);

    // On Device A: create DM, standalone group, and a Community (with Announcements + General + extra group)
    const dmRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${tokA.access}` },
      payload: { peer: bob },
    });
    const dm = dmRes.json() as { conversationId: string; topicId: string };

    const groupRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${tokA.access}` },
      payload: { name: "Founders chat", members: [bob] },
    });
    const group = groupRes.json() as { conversationId: string; topicId: string };

    const commRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${tokA.access}` },
      payload: { name: "Rocket booster", description: "Launch ops" },
    });
    expect(commRes.statusCode).toBe(200);
    const comm = commRes.json() as {
      id: string;
      announcementsConversationId: string;
      generalConversationId: string;
      groups: Array<{ id: string; topicId: string | null; isAnnouncement: boolean }>;
    };

    const extraGrpRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/servers/${comm.id}/groups`,
      headers: { authorization: `Bearer ${tokA.access}` },
      payload: { name: "Propulsion" },
    });
    expect(extraGrpRes.statusCode).toBe(200);
    const extraGrp = extraGrpRes.json() as { conversationId: string; topicId: string };

    // Post a message in DM and ack a receipt on Device A
    const sendRes = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${dm.topicId}/messages`,
      headers: { authorization: `Bearer ${tokA.access}`, "idempotency-key": "xdev-1" },
      payload: { envelope: makeAppEnvelope(42) },
    });
    expect(sendRes.statusCode).toBe(200);
    await ctx.app.inject({
      method: "POST",
      url: `/v1/conversations/${dm.conversationId}/receipts`,
      headers: { authorization: `Bearer ${tokA.access}` },
      payload: { seenSeq: 1 },
    });

    // Link a brand-new Device B on the SAME account (zero per-device state)
    const deviceB = generateDevice();
    const tokB = await issueAccess(ctx, alice, deviceB);

    // 1. GET /v1/conversations on Device B returns DM, standalone group, Announcements, General, and extra group
    const convListRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/conversations",
      headers: { authorization: `Bearer ${tokB.access}` },
    });
    expect(convListRes.statusCode).toBe(200);
    const convs = (
      convListRes.json() as {
        conversations: Array<{
          id: string;
          serverId: string | null;
          isAnnouncement: boolean;
          messageCount: number;
        }>;
      }
    ).conversations;
    const convIds = new Set(convs.map((c) => c.id));
    expect(convIds.has(dm.conversationId)).toBe(true);
    expect(convIds.has(group.conversationId)).toBe(true);
    expect(convIds.has(comm.announcementsConversationId)).toBe(true);
    expect(convIds.has(comm.generalConversationId)).toBe(true);
    expect(convIds.has(extraGrp.conversationId)).toBe(true);

    const annConv = convs.find((c) => c.id === comm.announcementsConversationId);
    expect(annConv?.serverId).toBe(comm.id);
    expect(annConv?.isAnnouncement).toBe(true);
    const dmConv = convs.find((c) => c.id === dm.conversationId);
    expect(dmConv?.messageCount).toBe(1);

    // 2. GET /v1/servers on Device B returns Rocket booster with Announcements, General, and extra group
    const serversRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${tokB.access}` },
    });
    expect(serversRes.statusCode).toBe(200);
    const serverList = (serversRes.json() as {
      servers: Array<{
        id: string;
        name: string;
        role: string;
        announcementsConversationId: string;
        generalConversationId: string;
        groups: Array<{ id: string; topicId: string | null; isMember: boolean }>;
      }>;
    }).servers;
    expect(serverList).toHaveLength(1);
    expect(serverList[0]?.id).toBe(comm.id);
    expect(serverList[0]?.name).toBe("Rocket booster");
    expect(serverList[0]?.announcementsConversationId).toBe(comm.announcementsConversationId);
    expect(serverList[0]?.generalConversationId).toBe(comm.generalConversationId);
    expect(serverList[0]?.groups.map((g) => g.id)).toEqual(
      expect.arrayContaining([
        comm.announcementsConversationId,
        comm.generalConversationId,
        extraGrp.conversationId,
      ]),
    );
    for (const g of serverList[0]!.groups) {
      expect(g.isMember).toBe(true);
      expect(g.topicId).toBeTruthy();
    }

    // 3. Device B can read message history and receipts
    const msgRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/topics/${dm.topicId}/messages`,
      headers: { authorization: `Bearer ${tokB.access}` },
    });
    expect(msgRes.statusCode).toBe(200);
    expect((msgRes.json() as { messages: unknown[] }).messages).toHaveLength(1);

    const recRes = await ctx.app.inject({
      method: "GET",
      url: `/v1/conversations/${dm.conversationId}/receipts`,
      headers: { authorization: `Bearer ${tokB.access}` },
    });
    expect(recRes.statusCode).toBe(200);
    expect((recRes.json() as { receipts: Array<{ seenSeq: number }> }).receipts[0]?.seenSeq).toBe(1);

    // 4. Owner-fallback check: even if server_members row is missing for an owned server,
    // GET /v1/servers on Device B still returns it with role: 'owner'.
    await ctx.db.delete(serverMembers).where(eq(serverMembers.serverId, comm.id));
    const fallbackRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/servers",
      headers: { authorization: `Bearer ${tokB.access}` },
    });
    expect(fallbackRes.statusCode).toBe(200);
    const fallbackServers = (fallbackRes.json() as { servers: Array<{ id: string; role: string }> }).servers;
    expect(fallbackServers.map((s) => ({ id: s.id, role: s.role }))).toEqual([
      { id: comm.id, role: "owner" },
    ]);
    // Verify server row itself still exists
    const srvRows = await ctx.db.select({ id: servers.id }).from(servers).where(eq(servers.id, comm.id));
    expect(srvRows).toHaveLength(1);
  });
});
