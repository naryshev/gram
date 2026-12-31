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
});
