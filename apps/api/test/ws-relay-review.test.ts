import { WsSubscribeMessageSchema } from "@gram/api-client";
import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  acl,
  conversations,
  hcsCache,
  idempotency,
  serverMembers,
  servers,
} from "../src/db/schema.js";
import { PostgresMessageRelay } from "../src/relay/postgres-relay.js";
import { submitTopicMessage } from "../src/relay/service.js";
import { WsHub } from "../src/ws/hub.js";
import { rateLimiter } from "../src/rate-limit.js";
import { generateDevice, insertActiveDevice, setupApi, signAuthText } from "./helpers.js";

const envelope = encodeBase64Url(
  encodeEnvelope({
    ver: 1,
    kind: EnvelopeKind.MLS_APP,
    offchain: false,
    body: Uint8Array.from([1, 2, 3]),
  }),
);

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("announcement transactions and closing WebSocket connections", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;
  let baseUrl = "";
  let seq = 0;

  beforeAll(async () => {
    ctx = await setupApi();
    baseUrl = await ctx.app.listen({ host: "127.0.0.1", port: 0 });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    rateLimiter.reset();
    if (ctx) await dropTriggers();
  });
  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });
  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  async function dropTriggers() {
    await api().sql.unsafe(
      "DROP TRIGGER IF EXISTS s1_relay_test_trigger ON idempotency;" +
        "DROP TRIGGER IF EXISTS s1_relay_delete_trigger ON idempotency;" +
        "DROP FUNCTION IF EXISTS s1_relay_test_trigger();" +
        "DROP FUNCTION IF EXISTS s1_fail_delete();",
    );
  }

  async function failOn(event: "update" | "commit", account: string) {
    await api().sql.unsafe(
      "CREATE OR REPLACE FUNCTION s1_relay_test_trigger() RETURNS trigger LANGUAGE plpgsql AS $fn$ " +
        "BEGIN IF NEW.account = '" +
        account +
        "' AND NEW.status = 'done' THEN " +
        "RAISE EXCEPTION 'injected idempotency failure'; END IF; RETURN NEW; END $fn$;",
    );
    if (event === "commit") {
      await api().sql.unsafe(
        "CREATE CONSTRAINT TRIGGER s1_relay_test_trigger AFTER UPDATE ON idempotency " +
          "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION s1_relay_test_trigger();",
      );
    } else {
      await api().sql.unsafe(
        "CREATE TRIGGER s1_relay_test_trigger BEFORE UPDATE ON idempotency " +
          "FOR EACH ROW EXECUTE FUNCTION s1_relay_test_trigger();",
      );
    }
  }

  async function fixture() {
    const n = ++seq;
    const account = "0.0." + Date.now() + String(n).padStart(3, "0");
    const device = generateDevice();
    await insertActiveDevice(api().db, account, device);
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
    expect(tok.statusCode, tok.body).toBe(200);
    const access = (tok.json() as { access: string }).access;

    const relay = new PostgresMessageRelay(api().db, { mirrorUrl: "http://127.0.0.1:1" });
    const topicId = await relay.createTopic({ memo: "announcement test" });
    const id = "s1-announcement-" + account;
    await api().db.insert(servers).values({ id, name: "test", owner: account });
    await api().db.insert(conversations).values({
      id,
      topicId,
      kind: "channel",
      serverId: id,
      createdBy: account,
      isAnnouncement: true,
    });
    await api().db.insert(acl).values({ conversationId: id, account, role: "owner" });
    await api()
      .db.insert(serverMembers)
      .values({ serverId: id, account, role: "owner", status: "member" });
    api().runtime.relay = relay;

    const caller = { account, deviceId: device.deviceId };
    const key = "key-" + id;
    const submit = (log?: { info: () => void }) =>
      submitTopicMessage(
        api().db,
        api().runtime,
        api().config,
        caller,
        topicId,
        envelope,
        key,
        log,
      );
    const messages = () => api().db.select().from(hcsCache).where(eq(hcsCache.topicId, topicId));
    const idem = async () =>
      (
        await api()
          .db.select()
          .from(idempotency)
          .where(
            and(
              eq(idempotency.account, account),
              eq(idempotency.topicId, topicId),
              eq(idempotency.key, key),
            ),
          )
      )[0];
    return { account, access, topicId, id, key, submit, messages, idem };
  }

  it("rolls back an announcement when its idempotency update fails and stores one message on retry", async () => {
    const f = await fixture();
    const publish = vi.spyOn(api().runtime.hub, "publishMsg");
    await failOn("update", f.account);
    await expect(f.submit()).rejects.toThrow();
    expect(await f.messages()).toHaveLength(0);
    expect(await f.idem()).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();

    await dropTriggers();
    const first = await f.submit();
    expect(await f.submit()).toMatchObject({ firstSeq: first.firstSeq, lastSeq: first.lastSeq });
    expect(await f.messages()).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await f.idem())?.status).toBe("done");
  });

  it("keeps a committed announcement idempotent when fan-out fails", async () => {
    const f = await fixture();
    let committedAtFanout: Promise<unknown> | undefined;
    let state: unknown;
    const publish = vi.spyOn(api().runtime.hub, "publishMsg").mockImplementation(() => {
      committedAtFanout = Promise.all([f.idem(), f.messages()]).then(([row, messages]) => {
        state = { status: row?.status, messages: messages.length };
      });
      throw new Error("fan-out failed");
    });
    await expect(
      f.submit({
        info: () => {
          throw new Error("log failed");
        },
      }),
    ).rejects.toThrow("fan-out failed");
    await committedAtFanout;
    expect(state).toEqual({ status: "done", messages: 1 });

    const retry = await f.submit();
    expect((await f.idem())?.response).toMatchObject({
      firstSeq: retry.firstSeq,
      lastSeq: retry.lastSeq,
    });
    expect(await f.messages()).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps one announcement when post-commit idempotency updates fail (fan-out fails: %s)",
    async (fanoutFails) => {
      const f = await fixture();
      const db = api().db;
      const original = db.transaction.bind(db);
      const tx = vi.spyOn(db, "transaction").mockImplementationOnce((async (
        ...args: Parameters<typeof db.transaction>
      ) => {
        const result = await original(...args);
        await failOn("update", f.account);
        await api().sql.unsafe(
          "CREATE OR REPLACE FUNCTION s1_fail_delete() RETURNS trigger LANGUAGE plpgsql AS $fn$ " +
            "BEGIN RAISE EXCEPTION 'injected error handler failure'; END $fn$;" +
            "CREATE TRIGGER s1_relay_delete_trigger BEFORE DELETE ON idempotency " +
            "FOR EACH STATEMENT EXECUTE FUNCTION s1_fail_delete();",
        );
        if (fanoutFails) throw new Error("connection lost after commit");
        return result;
      }) as typeof db.transaction);

      const first = await f.submit().catch((error: unknown) => error);
      tx.mockRestore();
      if (fanoutFails)
        expect(first).toMatchObject({ cause: { message: "injected error handler failure" } });
      else expect(first).toMatchObject({ topicId: f.topicId, delivered: true });

      expect((await f.idem())?.status).toBe("done");
      expect(await f.messages()).toHaveLength(1);
      const publish = vi.spyOn(api().runtime.hub, "publishMsg");
      const retry = await f.submit();
      expect((await f.idem())?.response).toMatchObject({
        firstSeq: retry.firstSeq,
        lastSeq: retry.lastSeq,
      });
      expect(await f.messages()).toHaveLength(1);
      expect(publish).not.toHaveBeenCalled();
      await dropTriggers();
    },
  );

  it("does not fan out an announcement when the transaction fails at commit", async () => {
    const f = await fixture();
    const publish = vi.spyOn(api().runtime.hub, "publishMsg");
    await failOn("commit", f.account);
    await expect(f.submit()).rejects.toThrow();
    expect(publish).not.toHaveBeenCalled();
    expect(await f.messages()).toHaveLength(0);
    expect(await f.idem()).toBeUndefined();
  });

  it("does not fan out when announcement authorization is revoked", async () => {
    const f = await fixture();
    const publish = vi.spyOn(api().runtime.hub, "publishMsg");
    await api().db.delete(serverMembers).where(eq(serverMembers.serverId, f.id));
    await expect(f.submit()).rejects.toMatchObject({ status: 403 });
    expect(publish).not.toHaveBeenCalled();
    expect(await f.messages()).toHaveLength(0);
  });

  it("returns 409 promptly when a pending idempotency row is deleted", async () => {
    const f = await fixture();
    const publish = vi.spyOn(api().runtime.hub, "publishMsg");
    await api().db.insert(idempotency).values({
      key: f.key,
      account: f.account,
      topicId: f.topicId,
      status: "pending",
      response: {},
    });
    const started = Date.now();
    const result = f.submit().then(
      () => null,
      (error: unknown) => error,
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await api().db.delete(idempotency).where(eq(idempotency.key, f.key));
    expect(await result).toMatchObject({ status: 409, message: "idempotent submit failed; retry" });
    expect(Date.now() - started).toBeLessThan(900);
    expect(publish).not.toHaveBeenCalled();
    expect(await f.messages()).toHaveLength(0);
  });

  it.each(["authentication", "subscription"] as const)(
    "does not register a socket that closes during %s",
    async (phase) => {
      const f = await fixture();
      const ticketRes = await api().app.inject({
        method: "POST",
        url: "/v1/ws/ticket",
        headers: { authorization: "Bearer " + f.access },
      });
      const { ticket } = ticketRes.json() as { ticket: string };
      const hub = api().runtime.hub;
      const added: ReturnType<WsHub["add"]>[] = [];
      const subscribe = vi.spyOn(hub, "subscribe");
      const originalAdd = hub.add.bind(hub);
      vi.spyOn(hub, "add").mockImplementation((socket, account, deviceId) => {
        const c = originalAdd(socket, account, deviceId);
        added.push(c);
        return c;
      });

      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holder: Promise<unknown> | undefined;
      const lock = async () => {
        let acquired!: () => void;
        const ready = new Promise<void>((resolve) => {
          acquired = resolve;
        });
        holder = api().sql.begin(async (tx) => {
          await tx.unsafe(
            phase === "authentication"
              ? "LOCK TABLE ws_tickets IN ACCESS EXCLUSIVE MODE"
              : "LOCK TABLE conversations IN ACCESS EXCLUSIVE MODE",
          );
          acquired();
          await released;
        });
        await Promise.race([ready, holder]);
      };

      let ws: WebSocket | undefined;
      try {
        if (phase === "authentication") await lock();
        ws = new WebSocket(
          baseUrl.replace(/^http/, "ws") + "/v1/ws?ticket=" + encodeURIComponent(ticket),
        );
        const socket = ws;
        await new Promise<void>((resolve, reject) => {
          socket.addEventListener("open", () => resolve(), { once: true });
          socket.addEventListener("error", () => reject(new Error("websocket error")), {
            once: true,
          });
        });
        if (phase === "subscription") {
          await until(() => added.length === 1 && added[0]!.readReceipts !== undefined);
          await new Promise((resolve) => setTimeout(resolve, 30));
          await lock();
          socket.send(JSON.stringify({ sub: [f.topicId] }));
        } else {
          socket.send(JSON.stringify({ sub: [f.topicId] }));
        }
        await until(async () => {
          const rows = await api().sql.unsafe(
            "SELECT count(*)::int AS n FROM pg_stat_activity " +
              "WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          return Number(rows[0]!.n) > 0;
        });

        const closed = new Promise<void>((resolve) =>
          socket.addEventListener("close", () => resolve(), { once: true }),
        );
        socket.close();
        await closed;
        if (phase === "subscription") {
          await until(() => added[0]!.socket.readyState !== 1);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        release();
        await holder;
        await until(async () => {
          const rows = await api().sql.unsafe(
            "SELECT count(*)::int AS n FROM ws_tickets WHERE account = '" +
              f.account +
              "' AND consumed_at IS NOT NULL",
          );
          return Number(rows[0]!.n) === 1;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(subscribe).not.toHaveBeenCalled();
        expect(hub.topicClients(f.topicId)).toHaveLength(0);
        expect(hub.deviceSocketCount(f.account, added[0]?.deviceId ?? "")).toBe(0);
      } finally {
        release();
        await holder;
        if (ws && ws.readyState <= 1) ws.close();
      }
    },
  );

  it("accepts 200 subscription topics and rejects 201 before authorization", async () => {
    const f = await fixture();
    const topics = Array.from({ length: 200 }, () => f.topicId);
    expect(WsSubscribeMessageSchema.safeParse({ sub: topics }).success).toBe(true);
    expect(WsSubscribeMessageSchema.safeParse({ sub: [...topics, f.topicId] }).success).toBe(false);

    const ticketRes = await api().app.inject({
      method: "POST",
      url: "/v1/ws/ticket",
      headers: { authorization: "Bearer " + f.access },
    });
    const { ticket } = ticketRes.json() as { ticket: string };
    const ws = new WebSocket(
      baseUrl.replace(/^http/, "ws") + "/v1/ws?ticket=" + encodeURIComponent(ticket),
    );
    const subscribe = vi.spyOn(api().runtime.hub, "subscribe");
    const next = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ws timeout")), 4000);
        ws.addEventListener(
          "message",
          (ev) => {
            clearTimeout(timer);
            resolve(JSON.parse(String(ev.data)) as Record<string, unknown>);
          },
          { once: true },
        );
      });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
      });
      const rejected = next();
      ws.send(JSON.stringify({ sub: [...topics, f.topicId] }));
      expect(await rejected).toHaveProperty("error");
      expect(subscribe).not.toHaveBeenCalled();

      const accepted = next();
      ws.send(JSON.stringify({ sub: topics }));
      expect(await accepted).toMatchObject({ type: "sub" });
      expect(subscribe).toHaveBeenCalledTimes(1);
    } finally {
      ws.close();
    }
  });
});
