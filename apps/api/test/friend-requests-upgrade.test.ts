import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createRuntime } from "../src/runtime.js";
import { buildServer } from "../src/server.js";
import { rateLimiter } from "../src/rate-limit.js";
import { generateDevice, signAuthText } from "./helpers.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";

const ADMIN_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const UPGRADE_DATABASE_URL = ADMIN_DATABASE_URL.replace(/\/[^/]+$/, "/gram_backend_fr_upgrade");
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

async function dropUpgradeDatabase(): Promise<void> {
  const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
  try {
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'gram_backend_fr_upgrade'`;
    await admin`DROP DATABASE IF EXISTS gram_backend_fr_upgrade`;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

describe("friend requests upgrade from 0000..0009", () => {
  afterAll(async () => {
    await dropUpgradeDatabase();
  });

  it("applies 0010 on a seeded 0000..0009 database and serves friend requests", async () => {
    await dropUpgradeDatabase();
    const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await admin`CREATE DATABASE gram_backend_fr_upgrade`;
    } finally {
      await admin.end({ timeout: 5 });
    }

    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    const legacy = files.filter((name) => name < "0010");
    expect(legacy.at(-1)).toBe("0009_device_revoke_envelope.sql");
    expect(files).toContain("0010_friend_requests.sql");

    const sql = postgres(UPGRADE_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await sql`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
      for (const file of legacy) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
        });
      }
      // Seed legacy data that must survive the upgrade untouched.
      await sql`INSERT INTO accounts (account, network) VALUES ('0.0.9101', 'mainnet'), ('0.0.9102', 'mainnet')`;
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by, dm_pair_key) VALUES ('legacy-dm', '0.0.99001', 'dm', '0.0.9101', '0.0.9101:0.0.9102')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES ('legacy-dm', '0.0.9101', 'owner'), ('legacy-dm', '0.0.9102', 'member')`;
      const before = await sql`SELECT to_regclass('friend_requests') AS t`;
      expect(before[0]!.t).toBeNull();
    } finally {
      await sql.end({ timeout: 5 });
    }

    const applied = await migrate(UPGRADE_DATABASE_URL);
    expect(applied).toEqual(files.filter((name) => name >= "0010"));

    const check = postgres(UPGRADE_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      const conv = await check`SELECT id, dm_pair_key FROM conversations WHERE id = 'legacy-dm'`;
      expect(conv[0]!.dm_pair_key).toBe("0.0.9101:0.0.9102");
      const count = await check`SELECT count(*)::int AS n FROM friend_requests`;
      expect(count[0]!.n).toBe(0);
    } finally {
      await check.end({ timeout: 5 });
    }

    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-value-32bytes-min";
    process.env.LOG_LEVEL = "silent";
    process.env.EXPLORE_INDEXER_ENABLED = "false";
    rateLimiter.reset();
    const config = loadConfig({ ...process.env, DATABASE_URL: UPGRADE_DATABASE_URL });
    const { db, sql: dbSql } = createDb(UPGRADE_DATABASE_URL);
    const runtime = await createRuntime(config, db, { mirror: new MemoryMirrorFetcher() });
    const app = await buildServer(config, db, runtime);
    await app.ready();
    try {
      async function login(account: string): Promise<string> {
        const device = generateDevice();
        await dbSql`INSERT INTO accounts (account, network) VALUES (${account}, 'mainnet') ON CONFLICT DO NOTHING`;
        await dbSql`INSERT INTO devices (account, device_id, device_pk, status, inbox_topic) VALUES (${account}, ${device.deviceId}, ${device.devicePk}, 'active', '0.0.100')`;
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
        return (token.json() as { access: string }).access;
      }
      const a = await login("0.0.9101");
      const b = await login("0.0.9102");
      const created = await app.inject({
        method: "POST",
        url: "/v1/friend-requests",
        headers: { authorization: `Bearer ${a}` },
        payload: { toAccount: "0.0.9102", introMessage: "hello from legacy" },
      });
      expect(created.statusCode).toBe(201);
      const accepted = await app.inject({
        method: "POST",
        url: `/v1/friend-requests/${created.json().request.id}/accept`,
        headers: { authorization: `Bearer ${b}` },
      });
      expect(accepted.statusCode).toBe(200);
      // Reuses the pre-existing legacy DM keyed by dm_pair_key.
      expect(accepted.json().conversationId).toBe("legacy-dm");
      const list = await app.inject({
        method: "GET",
        url: "/v1/friend-requests",
        headers: { authorization: `Bearer ${a}` },
      });
      expect(list.json().friends).toHaveLength(1);
    } finally {
      await app.close();
      await dbSql.end({ timeout: 5 });
    }
  });
});
