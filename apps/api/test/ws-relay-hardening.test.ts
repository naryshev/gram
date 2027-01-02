import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import type { WebSocket as WsSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WsHub } from "../src/ws/hub.js";
import { generateDevice, insertActiveDevice, setupApi, signAuthText } from "./helpers.js";

function makeMlsAppEnvelope(byte: number): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: Uint8Array.from([byte, byte + 1, byte + 2]),
    }),
  );
}

function nextJson(ws: WebSocket, timeoutMs = 4000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws timeout")), timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMsg);
      resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    ws.addEventListener("message", onMsg);
  });
}

describe("WS and relay realtime hardening", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    ctx = await setupApi();
    baseUrl = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function issueAccess(account: string, device: ReturnType<typeof generateDevice>) {
    const ch = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = ch.json() as { nonce: string; text: string };
    const tok = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    return (tok.json() as { access: string }).access;
  }

  async function connectWs(access: string): Promise<WebSocket> {
    const tRes = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: `Bearer ${access}` },
    });
    expect(tRes.statusCode).toBe(200);
    const { ticket } = tRes.json() as { ticket: string };
    const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/v1/ws?ticket=${encodeURIComponent(ticket)}`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    return ws;
  }

  it("subscribes authorized topics in a mixed batch even when one topic is unauthorized", async () => {
    const alice = `0.0.${Date.now()}1`;
    const bob = `0.0.${Date.now()}2`;
    const mallory = `0.0.${Date.now()}3`;
    const dAlice = generateDevice();
    const dBob = generateDevice();
    const dMallory = generateDevice();
    await insertActiveDevice(api().db, alice, dAlice);
    await insertActiveDevice(api().db, bob, dBob);
    await insertActiveDevice(api().db, mallory, dMallory);

    const aliceAccess = await issueAccess(alice, dAlice);
    const bobAccess = await issueAccess(bob, dBob);
    const malloryAccess = await issueAccess(mallory, dMallory);

    const dmRes = await api().app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${aliceAccess}` },
      payload: { peer: bob },
    });
    expect(dmRes.statusCode).toBe(200);
    const validTopic = (dmRes.json() as { topicId: string }).topicId;

    const otherGroup = await api().app.inject({
      method: "POST",
      url: "/v1/groups",
      headers: { authorization: `Bearer ${malloryAccess}` },
      payload: { members: [] },
    });
    expect(otherGroup.statusCode).toBe(200);
    const forbiddenTopic = (otherGroup.json() as { topicId: string }).topicId;

    const wsBob = await connectWs(bobAccess);
    try {
      const ackPromise = nextJson(wsBob);
      wsBob.send(JSON.stringify({ sub: [validTopic, forbiddenTopic] }));
      const ack = await ackPromise;
      expect(ack).toEqual({ type: "sub", topics: [validTopic], denied: [forbiddenTopic] });

      // Verify realtime delivery still works on validTopic
      const msgPromise = nextJson(wsBob);
      const sendRes = await api().app.inject({
        method: "POST",
        url: `/v1/topics/${validTopic}/messages`,
        headers: {
          authorization: `Bearer ${aliceAccess}`,
          "idempotency-key": `k-${Date.now()}`,
        },
        payload: { envelope: makeMlsAppEnvelope(7) },
      });
      expect(sendRes.statusCode).toBe(200);
      const frame = await msgPromise;
      expect(frame.type).toBe("msg");
      expect(frame.topicId).toBe(validTopic);
    } finally {
      wsBob.close();
    }
  });

  it("returns FORBIDDEN when all topics in a batch are unauthorized", async () => {
    const alice = `0.0.${Date.now()}4`;
    const dAlice = generateDevice();
    await insertActiveDevice(api().db, alice, dAlice);
    const access = await issueAccess(alice, dAlice);

    const ws = await connectWs(access);
    try {
      const errPromise = nextJson(ws);
      ws.send(JSON.stringify({ sub: ["0.0.999999999"] }));
      const frame = await errPromise;
      expect(frame).toEqual({ error: { code: "FORBIDDEN", message: "unauthorized topic" } });
    } finally {
      ws.close();
    }
  });

  it("continues hub fan-out to remaining sockets when one socket.send throws", () => {
    const hub = new WsHub();
    const received: string[] = [];
    const brokenSocket = {
      readyState: 1,
      on: () => {},
      send: () => {
        throw new Error("EPIPE");
      },
      close: () => {},
    } as unknown as WsSocket;
    const healthySocket = {
      readyState: 1,
      on: () => {},
      send: (payload: string) => {
        received.push(payload);
      },
      close: () => {},
    } as unknown as WsSocket;

    const c1 = hub.add(brokenSocket, "0.0.1", "dev1");
    const c2 = hub.add(healthySocket, "0.0.1", "dev2");
    hub.subscribe(c1, ["0.0.500"]);
    hub.subscribe(c2, ["0.0.500"]);

    const sent = hub.publishMsg({
      type: "msg",
      topicId: "0.0.500",
      firstSeq: 1,
      lastSeq: 1,
      consensusTimestamp: "1700000000.000000000",
      payload: "AAAA",
    });
    expect(sent).toBe(1);
    expect(received).toHaveLength(1);
    expect(hub.topicClients("0.0.500")).toHaveLength(1);
  });
});
