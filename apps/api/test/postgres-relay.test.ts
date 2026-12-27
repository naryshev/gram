import {
  EnvelopeKind,
  encodeBase64Url,
  encodeEnvelope,
  parseBindingText,
} from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { relayTopics } from "../src/db/schema.js";
import { PostgresMessageRelay } from "../src/relay/postgres-relay.js";
import { createRuntime } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import { rateLimiter } from "../src/rate-limit.js";
import type { AccountKey } from "@gram/ledger";
import {
  generateAccountKey,
  generateDevice,
  signAuthText,
  signWalletText,
  TEST_DATABASE_URL,
} from "./helpers.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";
import { eq } from "drizzle-orm";

const PRODUCTION_ENV = {
  NODE_ENV: "production",
  DATABASE_URL: TEST_DATABASE_URL,
  JWT_SECRET: "production-secret-value-32bytes!!",
  S3_ENDPOINT: "https://s3.example",
  S3_BUCKET: "gram-prod",
  S3_ACCESS_KEY: "prod-access",
  S3_SECRET_KEY: "prod-secret-value",
  LOG_LEVEL: "silent",
  EXPLORE_INDEXER_ENABLED: "false",
} as const;

function mlsAppEnvelope(fill = 1): string {
  return encodeBase64Url(
    encodeEnvelope({
      ver: 1,
      kind: EnvelopeKind.MLS_APP,
      offchain: false,
      body: new Uint8Array([fill, 2, 3, 4]),
    }),
  );
}

async function truncateRelayTables(sql: Awaited<ReturnType<typeof createDb>>["sql"]) {
  await sql`
    TRUNCATE TABLE
      invite_redemptions,
      invites,
      server_members,
      channels,
      servers,
      device_conversations,
      acl,
      conversations,
      key_packages,
      device_prepares,
      devices,
      accounts,
      blobs,
      blob_usage,
      hcs_cache,
      idempotency,
      auth_challenges,
      refresh_tokens,
      push_subs,
      relay_state,
      relay_topics,
      ws_tickets,
      wallet_directory
    RESTART IDENTITY CASCADE
  `;
}

describe("PostgresMessageRelay", () => {
  let sql: Awaited<ReturnType<typeof createDb>>["sql"] | undefined;
  let db: Awaited<ReturnType<typeof createDb>>["db"] | undefined;

  beforeAll(async () => {
    await migrate(TEST_DATABASE_URL);
    const created = createDb(TEST_DATABASE_URL);
    db = created.db;
    sql = created.sql;
    await truncateRelayTables(created.sql);
  });

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  function relayDb() {
    if (!db) throw new Error("db not started");
    return db;
  }

  it("allocates strictly monotonic unique sequences under concurrent submits", async () => {
    const relay = new PostgresMessageRelay(relayDb(), {
      mirrorUrl: "https://mainnet.mirrornode.hedera.com/api/v1",
    });
    const topicId = await relay.createTopic({ memo: "gram/1 conv" });
    expect(topicId).toMatch(/^0\.0\.[1-9][0-9]*$/);
    expect(Number(topicId.slice(4))).toBeGreaterThanOrEqual(1_000_000);

    const payload = new Uint8Array([9, 8, 7, 6]);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => relay.submit(topicId, payload, { maxChunks: 6 })),
    );
    const sequences = results.flatMap((result) => {
      const span: number[] = [];
      for (let seq = result.firstSeq; seq <= result.lastSeq; seq++) span.push(seq);
      return span;
    });
    expect(sequences).toHaveLength(25);
    expect(new Set(sequences).size).toBe(25);
    expect([...sequences].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 1),
    );
    for (const result of results) {
      expect(result.consensusTimestamp).toMatch(/^\d+\.\d{9}$/);
    }

    const chunks = await relay.getChunks(topicId, { afterSequence: 0, limit: 100 });
    expect(chunks.map((chunk) => chunk.sequenceNumber)).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 1),
    );
    await relay.close();
  });

  it("skips allocated topic IDs that already exist", async () => {
    const relay = new PostgresMessageRelay(relayDb(), {
      mirrorUrl: "https://mainnet.mirrornode.hedera.com/api/v1",
    });
    const first = await relay.createTopic({ memo: "gram/1 conv" });
    const nextNum = Number(first.slice(4)) + 1;
    await relayDb()
      .insert(relayTopics)
      .values({ topicId: `0.0.${nextNum}`, memo: "occupied", nextSeq: 0, isDirectory: false });
    const created = await relay.createTopic({ memo: "gram/1 conv" });
    expect(created).not.toBe(`0.0.${nextNum}`);
    expect(Number(created.slice(4))).toBeGreaterThan(nextNum);
    await relay.close();
  });

  it("rejects submits to nonexistent topics cleanly", async () => {
    const relay = new PostgresMessageRelay(relayDb(), {
      mirrorUrl: "https://mainnet.mirrornode.hedera.com/api/v1",
    });
    await expect(relay.submit("0.0.999999999", new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /not found|unknown topic/i,
    );
    await relay.close();
  });

  it("persists multi-chunk payloads with contiguous sequence numbers", async () => {
    const relay = new PostgresMessageRelay(relayDb(), {
      mirrorUrl: "https://mainnet.mirrornode.hedera.com/api/v1",
    });
    const topicId = await relay.createTopic({ memo: "gram/1 conv" });
    const payload = new Uint8Array(1500).fill(7);
    const submitted = await relay.submit(topicId, payload, { maxChunks: 6 });
    expect(submitted.lastSeq).toBe(submitted.firstSeq + 1);
    const chunks = await relay.getChunks(topicId, { afterSequence: 0, limit: 10 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.chunkNumber).toBe(1);
    expect(chunks[1]?.chunkNumber).toBe(2);
    expect(chunks[0]?.chunkTotal).toBe(2);
    expect(chunks[0]?.initialTransactionId).toBe(chunks[1]?.initialTransactionId);
    await relay.close();
  });
});

describe("Postgres relay production server durability", () => {
  const accountKeys = new Map<string, AccountKey>();

  async function boot() {
    process.env.LOG_LEVEL = "silent";
    rateLimiter.reset();
    await migrate(TEST_DATABASE_URL);
    const config = loadConfig({ ...PRODUCTION_ENV });
    expect(config.hcs.backend).toBe("postgres");
    const { db, sql } = createDb(TEST_DATABASE_URL);
    const runtime = await createRuntime(config, db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async (account) => accountKeys.get(account) ?? { type: "UNSUPPORTED" },
    });
    const app = await buildServer(config, db, runtime);
    await app.ready();
    return { app, db, sql, config, runtime };
  }

  it("reuses the directory topic and keeps KEY_BINDING plus messages across restart", async () => {
    await migrate(TEST_DATABASE_URL);
    const setup = createDb(TEST_DATABASE_URL);
    await truncateRelayTables(setup.sql);
    await setup.sql.end({ timeout: 5 });

    const first = await boot();
    const directoryTopic = first.runtime.directoryTopic;
    expect(directoryTopic).toMatch(/^0\.0\.[1-9][0-9]*$/);

    const account = `0.0.${Date.now()}77`;
    const wallet = generateAccountKey();
    accountKeys.set(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await first.app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string; inboxTopic: string; dirTopic: string };
    expect(prep.dirTopic).toBe(directoryTopic);
    expect(parseBindingText(prep.template)?.deviceId).toBe(device.deviceId);

    const registered = await first.app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);

    const challenge = await first.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await first.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    expect(token.statusCode).toBe(200);
    const access = (token.json() as { access: string }).access;

    const created = await first.app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${access}` },
      payload: { kind: "conversation" },
    });
    expect(created.statusCode).toBe(200);
    const topicId = (created.json() as { topicId: string }).topicId;
    const envelope = mlsAppEnvelope(11);
    const submitted = await first.app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope },
    });
    expect(submitted.statusCode).toBe(200);

    const directoryRows = await first.db
      .select()
      .from(relayTopics)
      .where(eq(relayTopics.isDirectory, true));
    expect(directoryRows).toHaveLength(1);
    expect(directoryRows[0]?.topicId).toBe(directoryTopic);

    await first.app.close();
    await first.sql.end({ timeout: 5 });

    const second = await boot();
    expect(second.runtime.directoryTopic).toBe(directoryTopic);

    const directory = await second.app.inject({
      method: "GET",
      url: `/v1/directory/${account}`,
    });
    expect(directory.statusCode).toBe(200);
    const directoryBody = directory.json() as {
      devices: Array<{ deviceId: string; status: string }>;
    };
    expect(directoryBody.devices).toHaveLength(1);
    expect(directoryBody.devices[0]?.status).toBe("active");

    const challenge2 = await second.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued2 = challenge2.json() as { nonce: string; text: string };
    const token2 = await second.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued2.nonce,
        sig: signAuthText(device.secretKey, issued2.text),
      },
    });
    expect(token2.statusCode).toBe(200);
    const access2 = (token2.json() as { access: string }).access;

    const page = await second.app.inject({
      method: "GET",
      url: `/v1/topics/${topicId}/messages?after=0&limit=10`,
      headers: { authorization: `Bearer ${access2}` },
    });
    expect(page.statusCode).toBe(200);
    const messages = (page.json() as { messages: Array<{ payload: string }> }).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.payload).toBe(envelope);

    await second.app.close();
    await second.sql.end({ timeout: 5 });
  });

  it("idempotently materializes GRAM_DIRECTORY_TOPIC in relay_topics", async () => {
    const configured = "0.0.424242";
    await migrate(TEST_DATABASE_URL);
    const setup = createDb(TEST_DATABASE_URL);
    await truncateRelayTables(setup.sql);
    const config = loadConfig({ ...PRODUCTION_ENV, GRAM_DIRECTORY_TOPIC: configured });
    const runtime = await createRuntime(config, setup.db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async () => ({ type: "UNSUPPORTED" }),
    });
    expect(runtime.directoryTopic).toBe(configured);
    const again = await createRuntime(config, setup.db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async () => ({ type: "UNSUPPORTED" }),
    });
    expect(again.directoryTopic).toBe(configured);
    const rows = await setup.db.select().from(relayTopics).where(eq(relayTopics.topicId, configured));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.isDirectory).toBe(true);
    await runtime.relay.close();
    await again.relay.close();
    await setup.sql.end({ timeout: 5 });
  });

  it("maps a missing relay topic submit to HTTP 404", async () => {
    await migrate(TEST_DATABASE_URL);
    const setup = createDb(TEST_DATABASE_URL);
    await truncateRelayTables(setup.sql);
    await setup.sql.end({ timeout: 5 });

    const ctx = await boot();
    const account = `0.0.${Date.now()}88`;
    const wallet = generateAccountKey();
    accountKeys.set(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    const prep = prepared.json() as { template: string };
    await ctx.app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    const challenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const token = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    const access = (token.json() as { access: string }).access;
    const created = await ctx.app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${access}` },
      payload: { kind: "conversation" },
    });
    const topicId = (created.json() as { topicId: string }).topicId;
    await ctx.sql`DELETE FROM relay_topics WHERE topic_id = ${topicId}`;
    const submitted = await ctx.app.inject({
      method: "POST",
      url: `/v1/topics/${topicId}/messages`,
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: mlsAppEnvelope(3) },
    });
    expect(submitted.statusCode).toBe(404);
    expect(submitted.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    await ctx.app.close();
    await ctx.sql.end({ timeout: 5 });
  });
});
