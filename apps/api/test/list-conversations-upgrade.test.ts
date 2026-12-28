import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";

const ADMIN_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const UPGRADE_DB = "gram_listconv_upgrade";
const UPGRADE_DATABASE_URL = ADMIN_DATABASE_URL.replace(/\/[^/]+$/, "/" + UPGRADE_DB);
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

async function dropUpgradeDatabase(): Promise<void> {
  const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
  try {
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${UPGRADE_DB}`;
    await admin.unsafe(`DROP DATABASE IF EXISTS ${UPGRADE_DB}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

describe("conversation created_at upgrade from 0000..0010", () => {
  afterAll(async () => {
    await dropUpgradeDatabase();
  });

  it("adds conversations.created_at and backfills existing rows from relay_topics / hcs_cache", async () => {
    await dropUpgradeDatabase();
    const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await admin.unsafe(`CREATE DATABASE ${UPGRADE_DB}`);
    } finally {
      await admin.end({ timeout: 5 });
    }

    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    const legacy = files.filter((name) => name < "0011");
    expect(legacy.at(-1)).toBe("0010_friend_requests.sql");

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
      await sql`INSERT INTO accounts (account, network) VALUES ('0.0.9201', 'mainnet')`;
      // Relay-backed conversation: created_at comes from relay_topics.
      await sql`INSERT INTO relay_topics (topic_id, created_at) VALUES ('0.0.99101', '2026-01-02T03:04:05Z')`;
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by) VALUES ('legacy-group', '0.0.99101', 'group', '0.0.9201')`;
      // Hedera-backed conversation without a relay_topics row: falls back to first cached message.
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by) VALUES ('legacy-hcs', '0.0.99102', 'group', '0.0.9201')`;
      await sql`INSERT INTO hcs_cache (topic_id, sequence, consensus_ts, payload) VALUES ('0.0.99102', 1, '1767322445.000000000', '\x01'), ('0.0.99102', 2, '1767322545.000000000', '\x01')`;
      // No relay row and no messages: falls back to migration time.
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by) VALUES ('legacy-bare', '0.0.99103', 'group', '0.0.9201')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES ('legacy-group', '0.0.9201', 'owner'), ('legacy-hcs', '0.0.9201', 'owner'), ('legacy-bare', '0.0.9201', 'owner')`;

      const migration = await readFile(path.join(migrationsDir, "0011_conversation_created_at.sql"), "utf8");
      const rows = await sql.begin(async (tx) => {
        await tx.unsafe(migration);
        await tx`INSERT INTO schema_migrations (id) VALUES ('0011_conversation_created_at.sql')`;
        return tx`SELECT id, created_at FROM conversations ORDER BY id`;
      });
      const byId = new Map(rows.map((row) => [row.id as string, row.created_at as Date]));
      expect(byId.get("legacy-group")!.toISOString()).toBe("2026-01-02T03:04:05.000Z");
      expect(byId.get("legacy-hcs")!.toISOString()).toBe(new Date(1767322445 * 1000).toISOString());
      const bare = byId.get("legacy-bare")!;
      expect(Math.abs(bare.getTime() - Date.now())).toBeLessThan(5 * 60_000);

      const col = await sql`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'conversations' AND column_name = 'created_at'`;
      expect(col[0]!.is_nullable).toBe("NO");
      expect(String(col[0]!.column_default)).toContain("now()");

      // Re-running is idempotent.
      await sql.unsafe(migration);
      const again = await sql`SELECT created_at FROM conversations WHERE id = 'legacy-group'`;
      expect((again[0]!.created_at as Date).toISOString()).toBe("2026-01-02T03:04:05.000Z");
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
