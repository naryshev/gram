import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { conversations, relayTopics } from "../src/db/schema.js";
import { PostgresMessageRelay } from "../src/relay/postgres-relay.js";
import { dmPairKey } from "../src/relay/service.js";
import { createRuntime } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import { rateLimiter } from "../src/rate-limit.js";
import { generateDevice, signAuthText } from "./helpers.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";

const BASE_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const PG_DATABASE_URL = BASE_DATABASE_URL.replace(/\/[^/]+$/, "/gram_backend_fr_pgrelay");

describe("friend requests with the production PostgresMessageRelay", () => {
  let sql: ReturnType<typeof createDb>["sql"];
  let db: ReturnType<typeof createDb>["db"];
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeAll(async () => {
    const admin = createDb(BASE_DATABASE_URL);
    try {
      await admin.sql`DROP DATABASE IF EXISTS gram_backend_fr_pgrelay`;
      await admin.sql`CREATE DATABASE gram_backend_fr_pgrelay`;
    } finally {
      await admin.sql.end({ timeout: 5 });
    }
    await migrate(PG_DATABASE_URL);
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-value-32bytes-min";
    process.env.EXPLORE_INDEXER_ENABLED = "false";
    const config = loadConfig({ ...process.env, DATABASE_URL: PG_DATABASE_URL });
    ({ db, sql } = createDb(PG_DATABASE_URL));
    const runtime = await createRuntime(config, db, { mirror: new MemoryMirrorFetcher() });
    // Swap in the production relay implementation (allocates topics in Postgres).
    runtime.relay = new PostgresMessageRelay(db, { mirrorUrl: config.hcs.mirrorUrl });
    app = await buildServer(config, db, runtime);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await sql?.end({ timeout: 5 });
    const admin = createDb(BASE_DATABASE_URL);
    try {
      await admin.sql`DROP DATABASE IF EXISTS gram_backend_fr_pgrelay`;
    } finally {
      await admin.sql.end({ timeout: 5 });
    }
  });

  let counter = 0;
  async function login(): Promise<{ account: string; access: string }> {
    counter += 1;
    rateLimiter.reset();
    const account = `0.0.${Date.now()}${String(counter).padStart(4, "0")}`;
    const device = generateDevice();
    await sql`INSERT INTO accounts (account, network) VALUES (${account}, 'mainnet') ON CONFLICT DO NOTHING`;
    await sql`INSERT INTO devices (account, device_id, device_pk, status, inbox_topic) VALUES (${account}, ${device.deviceId}, ${device.devicePk}, 'active', '0.0.100')`;
    const challenge = await app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    return { account, access: (token.json() as { access: string }).access };
  }

  function call(who: { access: string }, method: "GET" | "POST", url: string, payload?: unknown) {
    return app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${who.access}` },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  }

  it("B1: 24 concurrent accepts allocate DM topics on the transaction connection without deadlock", async () => {
    const pairs: Array<{
      from: { account: string; access: string };
      to: { account: string; access: string };
      id: string;
    }> = [];
    for (let i = 0; i < 24; i++) {
      const from = await login();
      const to = await login();
      const created = await call(from, "POST", "/v1/friend-requests", { toAccount: to.account });
      expect(created.statusCode).toBe(201);
      pairs.push({ from, to, id: created.json().request.id });
    }
    const results = await Promise.race([
      Promise.all(pairs.map((p) => call(p.to, "POST", `/v1/friend-requests/${p.id}/accept`))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
    ]);
    expect(results, "accepts deadlocked the connection pool").not.toBeNull();
    for (const [i, res] of results!.entries()) {
      expect(res.statusCode).toBe(200);
      const p = pairs[i]!;
      const dms = await db
        .select()
        .from(conversations)
        .where(eq(conversations.dmPairKey, dmPairKey(p.from.account, p.to.account)));
      expect(dms).toHaveLength(1);
      expect(dms[0]!.id).toBe(res.json().conversationId);
      const topic = await db
        .select()
        .from(relayTopics)
        .where(eq(relayTopics.topicId, dms[0]!.topicId));
      expect(topic).toHaveLength(1);
    }
    expect((await call(pairs[0]!.from, "GET", "/v1/friend-requests")).statusCode).toBe(200);
  }, 60_000);
});
