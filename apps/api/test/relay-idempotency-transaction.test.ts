import { EnvelopeKind, encodeBase64Url, encodeEnvelope } from "@gram/protocol";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { acl, conversations, devices, hcsCache, idempotency } from "../src/db/schema.js";
import { rateLimiter } from "../src/rate-limit.js";
import { PostgresMessageRelay } from "../src/relay/postgres-relay.js";
import { submitTopicMessage } from "../src/relay/service.js";
import { generateDevice, insertActiveDevice, setupApi } from "./helpers.js";

describe("non-announcement message idempotency transactions", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let seq = 0;

  beforeAll(async () => {
    ctx = await setupApi();
  });
  async function dropTrigger() {
    await ctx.sql.unsafe(
      "DROP TRIGGER IF EXISTS s1_message_idempotency_failure ON idempotency;" +
        "DROP FUNCTION IF EXISTS s1_message_idempotency_failure();",
    );
  }
  afterEach(async () => {
    vi.restoreAllMocks();
    rateLimiter.reset();
    await dropTrigger();
  });
  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  async function fixture(kind: "conversation" | "inbox") {
    const account = "0.0." + Date.now() + String(++seq).padStart(3, "0");
    const device = generateDevice();
    await insertActiveDevice(ctx.db, account, device);
    const relay = new PostgresMessageRelay(ctx.db, { mirrorUrl: "http://127.0.0.1:1" });
    const topicId = await relay.createTopic({ memo: "idempotency test" });
    const id = "s1-message-" + account;
    if (kind === "conversation") {
      await ctx.db.insert(conversations).values({ id, topicId, kind: "group", createdBy: account });
      await ctx.db.insert(acl).values({ conversationId: id, account, role: "owner" });
    } else {
      await ctx.db.update(devices).set({ inboxTopic: topicId }).where(eq(devices.account, account));
    }
    ctx.runtime.relay = relay;
    const key = "key-" + id;
    const envelope = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: kind === "conversation" ? EnvelopeKind.MLS_APP : EnvelopeKind.MLS_WELCOME,
        offchain: false,
        body: Uint8Array.from([1, 2, 3]),
      }),
    );
    const submit = () =>
      submitTopicMessage(
        ctx.db,
        ctx.runtime,
        ctx.config,
        { account, deviceId: device.deviceId },
        topicId,
        envelope,
        key,
      );
    const messages = () => ctx.db.select().from(hcsCache).where(eq(hcsCache.topicId, topicId));
    const marker = async () =>
      (
        await ctx.db
          .select()
          .from(idempotency)
          .where(
            and(
              eq(idempotency.account, account),
              eq(idempotency.topicId, topicId),
              eq(idempotency.key, key),
            ),
          )
      )[0];
    return { account, topicId, submit, messages, marker };
  }

  it.each(["conversation", "inbox"] as const)(
    "does not duplicate a %s message on retry after the done marker fails",
    async (kind) => {
      const f = await fixture(kind);
      const publish = vi.spyOn(ctx.runtime.hub, "publishMsg");
      await ctx.sql.unsafe(
        "CREATE OR REPLACE FUNCTION s1_message_idempotency_failure() RETURNS trigger LANGUAGE plpgsql AS $fn$ " +
          "BEGIN IF NEW.account = '" +
          f.account +
          "' AND NEW.status = 'done' THEN " +
          "RAISE EXCEPTION 'injected idempotency failure'; END IF; RETURN NEW; END $fn$;" +
          "CREATE TRIGGER s1_message_idempotency_failure BEFORE UPDATE ON idempotency " +
          "FOR EACH ROW EXECUTE FUNCTION s1_message_idempotency_failure();",
      );

      await expect(f.submit()).rejects.toThrow();
      const storedAfterFailure = await f.messages();
      const publishedAfterFailure = publish.mock.calls.length;
      const markerAfterFailure = await f.marker();
      await dropTrigger();

      const retry = await f.submit();
      expect(await f.submit()).toEqual(retry);
      expect(await f.messages()).toHaveLength(1);
      expect(storedAfterFailure).toHaveLength(0);
      expect(publishedAfterFailure).toBe(0);
      expect(markerAfterFailure).toBeUndefined();
      expect(publish).toHaveBeenCalledTimes(1);
      expect(await f.marker()).toMatchObject({ status: "done", response: retry });
    },
  );

  it("commits the message and done marker before fan-out and keeps both if fan-out fails", async () => {
    const f = await fixture("conversation");
    let observed: Promise<unknown> | undefined;
    const publish = vi.spyOn(ctx.runtime.hub, "publishMsg").mockImplementation(() => {
      observed = Promise.all([f.messages(), f.marker()]).then(([messages, marker]) => ({
        messages: messages.length,
        status: marker?.status,
      }));
      throw new Error("fan-out failed");
    });
    await expect(f.submit()).rejects.toThrow("fan-out failed");
    expect(await observed).toEqual({ messages: 1, status: "done" });
    const marker = await f.marker();
    expect(await f.submit()).toEqual(marker?.response);
    expect(await f.messages()).toHaveLength(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });
});
