import { acl, conversations, hcsCache } from "../src/db/schema.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

async function openWs(baseUrl: string, ticket: string): Promise<WebSocket> {
  const wsUrl = baseUrl.replace(/^http/, "ws") + "/v1/ws?ticket=" + encodeURIComponent(ticket);
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (ev) => reject(ev), { once: true });
  });
  return ws;
}

function collect(ws: WebSocket): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (ev) => {
    frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
  });
  return frames;
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("per-account chat-list state", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let baseUrl = "";

  beforeEach(async () => {
    ctx = await setupApi();
    await ctx.sql`TRUNCATE TABLE account_chat_threads, account_client_settings`;
    await ctx.app.listen({ port: 0, host: "127.0.0.1" });
    const address = ctx.app.server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    baseUrl = "http://127.0.0.1:" + address.port;
  });

  afterEach(async () => {
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });

  async function device(account: string) {
    const material = generateDevice();
    const tokens = await issueAccess(ctx, account, material);
    return tokens.access as string;
  }

  it("requires auth and keeps each account's chat state separate", async () => {
    const unauth = await ctx.app.inject({ method: "GET", url: "/v1/me/chat-state" });
    expect(unauth.statusCode).toBe(401);

    const alice = await device("0.0.8101");
    const bob = await device("0.0.8102");
    const hidden = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/chat-state/threads/group:abc123",
      headers: { authorization: "Bearer " + alice },
      payload: { hidden: true },
    });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.json()).toMatchObject({ threadKey: "group:abc123", hidden: true });

    const aliceState = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/chat-state",
      headers: { authorization: "Bearer " + alice },
    });
    expect(aliceState.json().threads).toHaveLength(1);

    const bobState = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/chat-state",
      headers: { authorization: "Bearer " + bob },
    });
    expect(bobState.statusCode).toBe(200);
    expect(bobState.json().threads).toEqual([]);
  });

  it("rejects unknown settings, oversized bodies, and invalid thread keys", async () => {
    const alice = await device("0.0.8103");
    const unknown = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/settings",
      headers: { authorization: "Bearer " + alice },
      payload: { privateKey: "secret" },
    });
    expect(unknown.statusCode).toBe(400);

    const huge = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/settings",
      headers: { authorization: "Bearer " + alice },
      payload: { uploadQuality: "x".repeat(2000) },
    });
    expect(huge.statusCode).toBe(413);

    const badKey = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/chat-state/threads/" + encodeURIComponent("../etc"),
      headers: { authorization: "Bearer " + alice },
      payload: { hidden: true },
    });
    expect(badKey.statusCode).toBe(400);
  });

  it("stores allow-listed settings and never moves clearedUpToSeq backwards", async () => {
    const alice = await device("0.0.8104");
    const saved = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/settings",
      headers: { authorization: "Bearer " + alice },
      payload: { enterToSend: false, uploadQuality: "hd" },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ enterToSend: false, uploadQuality: "hd" });

    await seedTopic("0.0.8104", "settingsDm", "0.0.88105", 9, "0.0.8104:0.0.8105");
    await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/chat-state/threads/0.0.8105",
      headers: { authorization: "Bearer " + alice },
      payload: { clearedUpToSeq: 9, markedUnread: true },
    });
    const later = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/chat-state/threads/0.0.8105",
      headers: { authorization: "Bearer " + alice },
      payload: { clearedUpToSeq: 3 },
    });
    expect(later.json()).toMatchObject({ clearedUpToSeq: 9, markedUnread: true });

    const state = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/chat-state",
      headers: { authorization: "Bearer " + alice },
    });
    expect(state.json().settings).toEqual({ enterToSend: false, uploadQuality: "hd" });
    expect(state.json().readReceipts).toBe(true);
  });

  it("pushes chat_state only to the same account's sockets", async () => {
    const aliceA = await device("0.0.8106");
    const aliceBDevice = generateDevice();
    const aliceB = (await issueAccess(ctx, "0.0.8106", aliceBDevice)).access as string;
    const bob = await device("0.0.8107");

    const ticket = async (token: string) => {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/ws/ticket",
        headers: { authorization: "Bearer " + token },
      });
      return (res.json() as { ticket: string }).ticket;
    };
    const sockA = await openWs(baseUrl, await ticket(aliceA));
    const sockB = await openWs(baseUrl, await ticket(aliceB));
    const sockOther = await openWs(baseUrl, await ticket(bob));
    const framesA = collect(sockA);
    const framesB = collect(sockB);
    const framesOther = collect(sockOther);

    const patched = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/chat-state/threads/group:live1",
      headers: { authorization: "Bearer " + aliceA },
      payload: { hidden: true },
    });
    expect(patched.statusCode).toBe(200);
    await waitFor(() => framesB.some((frame) => frame.type === "chat_state"));
    expect(framesB.find((frame) => frame.type === "chat_state")).toEqual({
      type: "chat_state",
      scope: "threads",
    });
    expect(framesA.some((frame) => frame.type === "chat_state")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(framesOther.some((frame) => frame.type === "chat_state")).toBe(false);

    sockA.close();
    sockB.close();
    sockOther.close();
  });

  it("rejects clear markers above the topic head or without a known accessible topic", async () => {
    const alice = await device("0.0.8201");
    const bob = await device("0.0.8202");
    await seedTopic("0.0.8201", "clearGroup", "0.0.88201", 10);
    await seedTopic("0.0.8201", "clearDm", "0.0.88202", 6, "0.0.8201:0.0.8202");

    const patch = (token: string, key: string, payload: Record<string, unknown>) =>
      ctx.app.inject({
        method: "PATCH",
        url: "/v1/me/chat-state/threads/" + encodeURIComponent(key),
        headers: { authorization: "Bearer " + token },
        payload,
      });

    const ok = await patch(alice, "group:clearGroup", { clearedUpToSeq: 10 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().clearedUpToSeq).toBe(10);
    expect((await patch(alice, "0.0.8202", { clearedUpToSeq: 6 })).statusCode).toBe(200);

    for (const [token, key, value] of [
      [alice, "group:clearGroup", 11],
      [alice, "group:clearGroup", Number.MAX_SAFE_INTEGER],
      [alice, "0.0.8202", 7],
      [alice, "group:missing", 1],
      [bob, "group:clearGroup", 1],
    ] as const) {
      const rejected = await patch(token, key, { clearedUpToSeq: value });
      expect(rejected.statusCode).toBe(400);
    }
    const state = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/chat-state",
      headers: { authorization: "Bearer " + alice },
    });
    expect(state.json().threads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadKey: "group:clearGroup", clearedUpToSeq: 10 }),
        expect.objectContaining({ threadKey: "0.0.8202", clearedUpToSeq: 6 }),
      ]),
    );
  });

  it("keeps readUpTo forward-only under concurrent writes and marks unread separately", async () => {
    const alice = await device("0.0.8203");
    const patch = (payload: Record<string, unknown>) =>
      ctx.app.inject({
        method: "PATCH",
        url: "/v1/me/chat-state/threads/group:reads",
        headers: { authorization: "Bearer " + alice },
        payload,
      });
    const results = await Promise.all([50, 10, 40, 5].map((readUpTo) => patch({ readUpTo })));
    expect(results.map((result) => result.statusCode)).toEqual([200, 200, 200, 200]);

    const unread = await patch({ markedUnread: true });
    expect(unread.json()).toMatchObject({ readUpTo: 50, markedUnread: true });
    const legacyNull = await patch({ readUpTo: null });
    expect(legacyNull.json()).toMatchObject({ readUpTo: 50, markedUnread: true });
    const rows = await ctx.sql.unsafe(
      "SELECT read_up_to, marked_unread FROM account_chat_threads WHERE account = '0.0.8203' AND thread_key = 'group:reads'",
    );
    expect(rows[0]).toMatchObject({ read_up_to: 50, marked_unread: true });
  });

  it("returns 400 for malformed JSON and prototype-polluting JSON bodies", async () => {
    const alice = await device("0.0.8204");
    for (const url of ["/v1/me/settings", "/v1/me/chat-state/threads/group:bad"]) {
      for (const payload of ["{bad", '{"__proto__":{"polluted":true}}', '{"__proto__":1}']) {
        const response = await ctx.app.inject({
          method: "PATCH",
          url,
          headers: { authorization: "Bearer " + alice, "content-type": "application/json" },
          payload,
        });
        expect(response.statusCode).toBe(400);
      }
    }
  });

  it("includes the existing typing-indicators setting in the chat-state snapshot", async () => {
    const alice = await device("0.0.8205");
    const update = await ctx.app.inject({
      method: "PATCH",
      url: "/v1/me/settings/typing-indicators",
      headers: { authorization: "Bearer " + alice },
      payload: { typingIndicators: false },
    });
    expect(update.statusCode).toBe(200);
    const state = await ctx.app.inject({
      method: "GET",
      url: "/v1/me/chat-state",
      headers: { authorization: "Bearer " + alice },
    });
    expect(state.json().typingIndicators).toBe(false);
  });

  async function seedTopic(
    account: string,
    id: string,
    topicId: string,
    head: number,
    dmPairKey: string | null = null,
  ) {
    await ctx.db.insert(conversations).values({
      id,
      topicId,
      kind: dmPairKey ? "dm" : "group",
      createdBy: account,
      dmPairKey,
    });
    await ctx.db.insert(acl).values({ conversationId: id, account, role: "owner" });
    await ctx.db.insert(hcsCache).values({
      topicId,
      sequence: head,
      consensusTs: "1790000000.000000000",
      payload: Buffer.from([1]),
    });
  }
});
