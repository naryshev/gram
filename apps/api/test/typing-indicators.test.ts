import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WsServerEventSchema } from "@gram/api-client";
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

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for websocket frame");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("typing indicators", () => {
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

  let offset = 0;
  beforeEach(() => {
    offset = 0;
    rateLimiter.reset();
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function fixture() {
    const a = await user();
    const b = await user();
    const c = await user();
    const outsider = await user();
    const created = await call(a, "POST", "/v1/groups", {
      name: "Typing",
      members: [b.account, c.account],
    });
    expect(created.statusCode, created.body).toBe(200);
    const group = created.json() as { conversationId: string; topicId: string };
    const other = (
      await call(outsider, "POST", "/v1/groups", { name: "Other", members: [b.account, c.account] })
    ).json() as { conversationId: string; topicId: string };
    const sa = await connect(a, [group.topicId]);
    const sa2 = await connect(a, [group.topicId]);
    const sb = await connect(b, [group.topicId, other.topicId]);
    const unsubscribed = await connect(c, [other.topicId]);
    const so = await connect(outsider, [other.topicId]);
    return { a, b, c, outsider, group, other, sa, sa2, sb, unsubscribed, so };
  }

  const send = (s: Socket, data: unknown) => s.ws.send(JSON.stringify(data));
  const typing = (s: Socket) => s.frames.filter((f) => f.type === "typing");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("delivers typing only to other members subscribed to the topic", async () => {
    const f = await fixture();
    send(f.sa, { type: "typing", topicId: f.group.topicId, state: "start" });
    await until(() => typing(f.sb).length === 1);
    const expected = {
      type: "typing",
      conversationId: f.group.conversationId,
      topicId: f.group.topicId,
      account: f.a.account,
      state: "start",
    };
    expect(typing(f.sb)).toEqual([expected]);
    expect(WsServerEventSchema.parse(typing(f.sb)[0])).toEqual(expected);

    send(f.sa, { type: "typing", conversationId: f.group.conversationId, state: "stop" });
    await until(() => typing(f.sb).length === 2);
    expect(typing(f.sb)[1]).toEqual({ ...expected, state: "stop" });

    send(f.sb, { type: "typing", conversationId: f.group.conversationId, state: "start" });
    await until(() => typing(f.sa).length === 1 && typing(f.sa2).length === 1);
    await settle();
    expect(typing(f.sa)).toHaveLength(1);
    expect(typing(f.sa2)).toHaveLength(1);
    expect(typing(f.sb)).toHaveLength(2);
    expect(f.unsubscribed.frames).toEqual([]);
    expect(f.so.frames).toEqual([]);
  });

  it("silently drops typing from non-members, including removed members", async () => {
    const f = await fixture();
    send(f.so, { type: "typing", topicId: f.group.topicId, state: "start" });
    send(f.so, { type: "typing", conversationId: f.group.conversationId, state: "stop" });
    send(f.so, { type: "typing", conversationId: "missing-conversation", state: "start" });
    send(f.so, { type: "typing", topicId: "invalid", state: "start" });

    await ctx.sql`DELETE FROM acl WHERE conversation_id = ${f.group.conversationId} AND account = ${f.b.account}`;
    send(f.sb, { type: "typing", topicId: f.group.topicId, state: "start" });

    await settle();
    for (const s of sockets) expect(s.frames).toEqual([]);
  });

  it("limits starts per device and conversation and caps stops separately", async () => {
    const f = await fixture();
    const start = { type: "typing", topicId: f.group.topicId, state: "start" };
    const stop = { type: "typing", topicId: f.group.topicId, state: "stop" };
    send(f.sa, start);
    await until(() => typing(f.sb).length === 1);

    // The same device cannot bypass the limit through another socket or identifier.
    send(f.sa2, start);
    send(f.sa2, { type: "typing", conversationId: f.group.conversationId, state: "start" });
    await settle();
    expect(typing(f.sb)).toHaveLength(1);

    for (let i = 0; i < 5; i++) send(f.sa, stop);
    await until(() => typing(f.sb).length === 4);
    await settle();
    expect(typing(f.sb).map((e) => e.state)).toEqual(["start", "stop", "stop", "stop"]);

    // Another conversation has an independent limit.
    send(f.sb, { type: "typing", topicId: f.other.topicId, state: "start" });
    send(f.sb, { type: "typing", topicId: f.group.topicId, state: "start" });
    await until(() => typing(f.so).length === 1 && typing(f.sa).length === 1);

    offset += 3000;
    send(f.sa, start);
    await until(() => typing(f.sb).length === 5);
    expect(typing(f.sb)[4]?.state).toBe("start");
    expect(f.sa.frames.filter((e) => "error" in e)).toEqual([]);
    expect(f.sa2.frames.filter((e) => "error" in e)).toEqual([]);
  });

  it("applies the reciprocal account setting in both directions", async () => {
    const f = await fixture();
    const url = "/v1/me/settings/typing-indicators";
    const initial = await call(f.a, "GET", url);
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json()).toEqual({ typingIndicators: true });
    expect((await call(f.a, "PATCH", url, { typingIndicators: "no" })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: "GET", url })).statusCode).toBe(401);

    const change = async (u: User, enabled: boolean) => {
      const res = await call(u, "PATCH", url, { typingIndicators: enabled });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ typingIndicators: enabled });
    };
    const emit = async (from: Socket) => {
      offset += 3000;
      send(from, { type: "typing", topicId: f.group.topicId, state: "start" });
      await settle();
    };

    await change(f.a, false);
    const [row] =
      await ctx.sql`SELECT typing_indicators_enabled FROM accounts WHERE account = ${f.a.account}`;
    expect(row?.typing_indicators_enabled).toBe(false);
    await emit(f.sa);
    expect(typing(f.sb)).toEqual([]);
    await emit(f.sb);
    expect(typing(f.sa)).toEqual([]);
    expect(typing(f.sa2)).toEqual([]);

    await change(f.a, true);
    await emit(f.sa);
    expect(typing(f.sb)).toHaveLength(1);
    await emit(f.sb);
    expect(typing(f.sa)).toHaveLength(1);

    await change(f.b, false);
    await emit(f.sa);
    expect(typing(f.sb)).toHaveLength(1);
    await emit(f.sb);
    expect(typing(f.sa)).toHaveLength(1);
    expect((await call(f.b, "GET", url)).json()).toEqual({ typingIndicators: false });
  });

  it("uses the read-receipt settings rate limit", async () => {
    const a = await user();
    const url = "/v1/me/settings/typing-indicators";
    for (let i = 0; i < 60; i++) {
      expect((await call(a, "GET", url)).statusCode).toBe(200);
    }
    expect((await call(a, "PATCH", url, { typingIndicators: false })).statusCode).toBe(429);
  });
});
