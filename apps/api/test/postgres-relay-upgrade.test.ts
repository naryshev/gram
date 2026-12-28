import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EnvelopeKind,
  encodeBase64Url,
  encodeEnvelope,
  parseBindingText,
} from "@gram/protocol";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { relayTopics } from "../src/db/schema.js";
import { createRuntime } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import { rateLimiter } from "../src/rate-limit.js";
import type { AccountKey } from "@gram/ledger";
import { eq } from "drizzle-orm";
import {
  generateAccountKey,
  generateDevice,
  signAuthText,
  signWalletText,
} from "./helpers.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";

const ADMIN_DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const UPGRADE_DATABASE_URL = ADMIN_DATABASE_URL.replace(/\/[^/]+$/, "/gram_upgrade");
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

const DIRECTORY_TOPIC = "0.0.88001";
const CONVERSATION_TOPIC = "0.0.88002";
const INBOX_TOPIC = "0.0.88003";
const PREPARE_INBOX_TOPIC = "0.0.88004";
const HIGH_TOPIC = "0.0.1500000";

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

async function recreateUpgradeDatabase(): Promise<void> {
  const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
  try {
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'gram_upgrade'`;
    await admin`DROP DATABASE IF EXISTS gram_upgrade`;
    await admin`CREATE DATABASE gram_upgrade`;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

async function applyMigrations(databaseUrl: string, files: string[]): Promise<void> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    for (const file of files) {
      const body = await readFile(path.join(migrationsDir, file), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
      });
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function seedLegacyState(databaseUrl: string): Promise<void> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await sql`INSERT INTO accounts (account, network) VALUES ('0.0.7001', 'mainnet')`;
    await sql`
      INSERT INTO devices (
        account, device_id, device_pk, inbox_topic, status, linked_seq, dir_topic
      ) VALUES (
        '0.0.7001',
        'legacy-device',
        'legacy-device-pk',
        ${INBOX_TOPIC},
        'active',
        2,
        ${DIRECTORY_TOPIC}
      )
    `;
    await sql`
      INSERT INTO device_prepares (account, device_pk, device_id, inbox_topic, expires_at)
      VALUES ('0.0.7001', 'prepare-pk', 'prepare-device', ${PREPARE_INBOX_TOPIC}, now() + interval '1 hour')
    `;
    await sql`
      INSERT INTO conversations (id, topic_id, kind, created_by)
      VALUES ('legacy-conv', ${CONVERSATION_TOPIC}, 'group', '0.0.7001')
    `;
    await sql`
      INSERT INTO acl (conversation_id, account, role)
      VALUES ('legacy-conv', '0.0.7001', 'owner')
    `;
    await sql`
      INSERT INTO relay_state (key, value)
      VALUES ('directory_topic', ${DIRECTORY_TOPIC})
    `;
    await sql`
      INSERT INTO hcs_cache (topic_id, sequence, consensus_ts, payload, initial_transaction_id, chunk_number, chunk_total)
      VALUES
        (${DIRECTORY_TOPIC}, 1, '1700000000.000000001', ${Buffer.from([1])}, 'legacy-dir-1', 1, 1),
        (${DIRECTORY_TOPIC}, 2, '1700000000.000000002', ${Buffer.from([2])}, 'legacy-dir-2', 1, 1),
        (${CONVERSATION_TOPIC}, 1, '1700000000.000000003', ${Buffer.from([3])}, 'legacy-conv-1', 1, 1),
        (${CONVERSATION_TOPIC}, 4, '1700000000.000000004', ${Buffer.from([4])}, 'legacy-conv-4', 1, 1),
        (${INBOX_TOPIC}, 3, '1700000000.000000005', ${Buffer.from([5])}, 'legacy-inbox-3', 1, 1),
        (${HIGH_TOPIC}, 7, '1700000000.000000006', ${Buffer.from([6])}, 'legacy-high-7', 1, 1)
    `;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

describe("Postgres relay upgrade from 0000..0005", () => {
  const accountKeys = new Map<string, AccountKey>();

  afterAll(async () => {
    const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'gram_upgrade'`;
      await admin`DROP DATABASE IF EXISTS gram_upgrade`;
    } finally {
      await admin.end({ timeout: 5 });
    }
  });

  it("backfills existing topics, preserves the directory topic, and continues sequences", async () => {
    await recreateUpgradeDatabase();
    const migrationFiles = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const beforeRelay = migrationFiles.filter((name) => name < "0006_postgres_relay.sql");
    expect(beforeRelay).toEqual([
      "0000_init.sql",
      "0001_mainnet_accounts.sql",
      "0002_milestone2.sql",
      "0003_review_pr10.sql",
      "0004_explore_wallet_directory.sql",
      "0005_servers_private_by_default.sql",
    ]);
    await applyMigrations(UPGRADE_DATABASE_URL, beforeRelay);
    await seedLegacyState(UPGRADE_DATABASE_URL);
    await applyMigrations(
      UPGRADE_DATABASE_URL,
      migrationFiles.filter((name) => name >= "0006_postgres_relay.sql"),
    );

    const { db, sql } = createDb(UPGRADE_DATABASE_URL);
    const backfilled = await db.select().from(relayTopics);
    const byId = new Map(backfilled.map((row) => [row.topicId, row]));
    expect(byId.get(DIRECTORY_TOPIC)?.isDirectory).toBe(true);
    expect(byId.get(DIRECTORY_TOPIC)?.nextSeq).toBe(2);
    expect(byId.get(CONVERSATION_TOPIC)?.nextSeq).toBe(4);
    expect(byId.get(INBOX_TOPIC)?.nextSeq).toBe(3);
    expect(byId.get(PREPARE_INBOX_TOPIC)?.nextSeq).toBe(0);
    expect(byId.get(HIGH_TOPIC)?.nextSeq).toBe(7);

    process.env.LOG_LEVEL = "silent";
    rateLimiter.reset();
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: UPGRADE_DATABASE_URL,
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
      LOG_LEVEL: "silent",
      EXPLORE_INDEXER_ENABLED: "false",
    });
    const runtime = await createRuntime(config, db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async (account) => accountKeys.get(account) ?? { type: "UNSUPPORTED" },
    });
    expect(runtime.directoryTopic).toBe(DIRECTORY_TOPIC);

    const app = await buildServer(config, db, runtime);
    await app.ready();

    const account = "0.0.7002";
    const wallet = generateAccountKey();
    accountKeys.set(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string; dirTopic: string };
    expect(prep.dirTopic).toBe(DIRECTORY_TOPIC);
    expect(parseBindingText(prep.template)?.dirTopic).toBe(DIRECTORY_TOPIC);

    const registered = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);
    expect((registered.json() as { sequence: number }).sequence).toBe(3);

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
    expect(token.statusCode).toBe(200);
    const access = (token.json() as { access: string }).access;

    await sql`
      INSERT INTO acl (conversation_id, account, role)
      VALUES ('legacy-conv', ${account}, 'member')
    `;
    const submitted = await app.inject({
      method: "POST",
      url: `/v1/topics/${CONVERSATION_TOPIC}/messages`,
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: mlsAppEnvelope(9) },
    });
    expect(submitted.statusCode).toBe(200);
    expect((submitted.json() as { firstSeq: number; lastSeq: number }).firstSeq).toBe(5);

    const created = await app.inject({
      method: "POST",
      url: "/v1/topics",
      headers: { authorization: `Bearer ${access}` },
      payload: { kind: "conversation" },
    });
    expect(created.statusCode).toBe(200);
    const newTopicId = (created.json() as { topicId: string }).topicId;
    expect(Number(newTopicId.slice(4))).toBeGreaterThan(1_500_000);

    await app.close();
    await runtime.relay.close();
    await sql.end({ timeout: 5 });
  });

  it("B3: backfills legacy DM pair keys so POST /v1/dms reuses the existing DM", async () => {
    await recreateUpgradeDatabase();
    const migrationFiles = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    await applyMigrations(
      UPGRADE_DATABASE_URL,
      migrationFiles.filter((name) => name < "0008_security_hardening.sql"),
    );

    const seed = postgres(UPGRADE_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await seed`INSERT INTO accounts (account, network) VALUES ('0.0.8101', 'mainnet'), ('0.0.8102', 'mainnet')`;
      await seed`
        INSERT INTO conversations (id, topic_id, kind, created_by)
        VALUES
          ('legacy-dm', '0.0.88101', 'dm', '0.0.8101'),
          ('legacy-dm-dup', '0.0.88102', 'dm', '0.0.8102')
      `;
      await seed`
        INSERT INTO acl (conversation_id, account, role)
        VALUES
          ('legacy-dm', '0.0.8101', 'owner'),
          ('legacy-dm', '0.0.8102', 'member'),
          ('legacy-dm-dup', '0.0.8102', 'owner'),
          ('legacy-dm-dup', '0.0.8101', 'member')
      `;
    } finally {
      await seed.end({ timeout: 5 });
    }

    const later = migrationFiles.filter((name) => name >= "0008_security_hardening.sql");
    await applyMigrations(UPGRADE_DATABASE_URL, later);
    // Idempotent rerun of the backfill statements.
    const rerun = postgres(UPGRADE_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      const body = await readFile(path.join(migrationsDir, "0008_security_hardening.sql"), "utf8");
      await rerun.unsafe(body);
      const keyed = await rerun`
        SELECT id, dm_pair_key
        FROM conversations
        WHERE kind = 'dm'
        ORDER BY id
      `;
      const byId = new Map(keyed.map((row) => [row.id as string, row.dm_pair_key as string | null]));
      expect(byId.get("legacy-dm")).toBe("0.0.8101:0.0.8102");
      expect(byId.get("legacy-dm-dup")).toBeNull();
    } finally {
      await rerun.end({ timeout: 5 });
    }

    const { db, sql } = createDb(UPGRADE_DATABASE_URL);
    process.env.LOG_LEVEL = "silent";
    rateLimiter.reset();
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: UPGRADE_DATABASE_URL,
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
      LOG_LEVEL: "silent",
      EXPLORE_INDEXER_ENABLED: "false",
    });
    const runtime = await createRuntime(config, db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async (account) => accountKeys.get(account) ?? { type: "UNSUPPORTED" },
    });
    const app = await buildServer(config, db, runtime);
    await app.ready();

    const account = "0.0.8101";
    const wallet = generateAccountKey();
    accountKeys.set(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();
    const prepared = await app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string };
    const registered = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);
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
    expect(token.statusCode).toBe(200);
    const access = (token.json() as { access: string }).access;

    const dm = await app.inject({
      method: "POST",
      url: "/v1/dms",
      headers: { authorization: `Bearer ${access}` },
      payload: { peer: "0.0.8102" },
    });
    expect(dm.statusCode).toBe(200);
    const body = dm.json() as { conversationId: string; topicId: string; created: boolean };
    expect(body.created).toBe(false);
    expect(body.conversationId).toBe("legacy-dm");
    expect(body.topicId).toBe("0.0.88101");

    const rows = await sql`SELECT id FROM conversations WHERE kind = 'dm'`;
    expect(rows).toHaveLength(2);

    await app.close();
    await runtime.relay.close();
    await sql.end({ timeout: 5 });
  });

  it("seeds a configured directory topic from hcs_cache and marks it is_directory", async () => {
    await recreateUpgradeDatabase();
    const migrationFiles = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    await applyMigrations(
      UPGRADE_DATABASE_URL,
      migrationFiles.filter((name) => name < "0006_postgres_relay.sql"),
    );
    await seedLegacyState(UPGRADE_DATABASE_URL);
    await applyMigrations(UPGRADE_DATABASE_URL, ["0006_postgres_relay.sql"]);

    const { db, sql } = createDb(UPGRADE_DATABASE_URL);
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: UPGRADE_DATABASE_URL,
      JWT_SECRET: "production-secret-value-32bytes!!",
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
      GRAM_DIRECTORY_TOPIC: CONVERSATION_TOPIC,
      LOG_LEVEL: "silent",
      EXPLORE_INDEXER_ENABLED: "false",
    });
    const runtime = await createRuntime(config, db, {
      mirror: new MemoryMirrorFetcher(),
      lookupAccountKey: async () => ({ type: "UNSUPPORTED" }),
    });
    expect(runtime.directoryTopic).toBe(CONVERSATION_TOPIC);
    const rows = await db.select().from(relayTopics).where(eq(relayTopics.topicId, CONVERSATION_TOPIC));
    expect(rows[0]?.nextSeq).toBe(4);
    expect(rows[0]?.isDirectory).toBe(true);
    const directories = await db.select().from(relayTopics).where(eq(relayTopics.isDirectory, true));
    expect(directories).toHaveLength(1);

    const submitted = await runtime.relay.submit(CONVERSATION_TOPIC, new Uint8Array([1, 2, 3]));
    expect(submitted.firstSeq).toBe(5);

    await runtime.relay.close();
    await sql.end({ timeout: 5 });
  });
});
