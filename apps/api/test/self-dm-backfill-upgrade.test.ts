import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { listConversations } from "../src/conversations/list.js";
import * as schema from "../src/db/schema.js";

const ADMIN_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const UPGRADE_DB = "gram_selfdm_upgrade";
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

describe("0012 hidden_at schema upgrade from 0000..0011", () => {
  afterAll(async () => {
    await dropUpgradeDatabase();
  });

  it("adds conversations.hidden_at without converting or hiding any one-member group, channel, or solo group", async () => {
    await dropUpgradeDatabase();
    const admin = postgres(ADMIN_DATABASE_URL, { max: 1, onnotice: () => undefined });
    try {
      await admin.unsafe(`CREATE DATABASE ${UPGRADE_DB}`);
    } finally {
      await admin.end({ timeout: 5 });
    }

    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    const legacy = files.filter((name) => name < "0012");
    expect(legacy.at(-1)).toBe("0011_conversation_created_at.sql");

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

      await sql`INSERT INTO accounts (account, network) VALUES
        ('0.0.91001', 'mainnet'),
        ('0.0.91002', 'mainnet'),
        ('0.0.91003', 'mainnet')`;

      // Account A: a one-member #general channel backing group (oldest), a phantom-looking
      // one-member group, and an explicit solo group. All stored identically server-side.
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by, created_at) VALUES
        ('a-general-channel', '0.0.1000021', 'group', '0.0.91001', '2026-12-27T10:00:00Z'),
        ('a-phantom',         '0.0.1000025', 'group', '0.0.91001', '2026-12-28T10:00:00Z'),
        ('a-solo-group',      '0.0.1000040', 'group', '0.0.91001', '2026-12-29T06:58:00Z')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('a-general-channel', '0.0.91001', 'owner'),
        ('a-phantom',         '0.0.91001', 'owner'),
        ('a-solo-group',      '0.0.91001', 'owner')`;

      // Account B: existing self-DM plus one-member groups.
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by, dm_pair_key, created_at) VALUES
        ('b-self-dm', '0.0.2000001', 'dm', '0.0.91002', '0.0.91002:0.0.91002', '2026-12-28T00:00:00Z'),
        ('b-solo-1',  '0.0.2000002', 'group', '0.0.91002', NULL, '2026-12-28T01:00:00Z')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('b-self-dm', '0.0.91002', 'owner'),
        ('b-solo-1',  '0.0.91002', 'owner')`;

      // Account C: two-member group.
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by) VALUES
        ('c-real-group', '0.0.3000001', 'group', '0.0.91003')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('c-real-group', '0.0.91003', 'owner'),
        ('c-real-group', '0.0.91002', 'member')`;

      const before = await sql`SELECT id, kind, dm_pair_key, server_id, channel_id FROM conversations ORDER BY id`;

      const migrationBody = await readFile(path.join(migrationsDir, "0012_self_dm_backfill.sql"), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(migrationBody);
        await tx`INSERT INTO schema_migrations (id) VALUES ('0012_self_dm_backfill.sql')`;
      });

      const columns = await sql`SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'conversations' AND column_name = 'hidden_at'`;
      expect(columns).toHaveLength(1);
      expect(columns[0]?.is_nullable).toBe("YES");

      const after = await sql`SELECT id, kind, dm_pair_key, server_id, channel_id, hidden_at FROM conversations ORDER BY id`;
      expect(after).toHaveLength(before.length);
      for (const row of after) {
        const prev = before.find((b) => b.id === row.id);
        expect(prev).toBeDefined();
        expect(row.kind).toBe(prev!.kind);
        expect(row.dm_pair_key).toBe(prev!.dm_pair_key);
        expect(row.hidden_at).toBeNull();
      }

      // Apply remaining migrations (e.g. 0013_conversation_name.sql) so the schema
      // matches the current Drizzle definition before calling listConversations().
      const remaining = (await readdir(migrationsDir))
        .filter((file) => file.endsWith(".sql") && file > "0012_self_dm_backfill.sql")
        .sort();
      for (const file of remaining) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
        });
      }

      const db = drizzle(sql, { schema });
      const listedA = await listConversations(db, "0.0.91001");
      expect(listedA.conversations.map((c) => c.id).sort()).toEqual(
        ["a-general-channel", "a-phantom", "a-solo-group"].sort(),
      );
      expect(listedA.conversations.every((c) => c.kind === "group")).toBe(true);

      const listedB = await listConversations(db, "0.0.91002");
      expect(listedB.conversations.map((c) => c.id).sort()).toEqual(
        ["b-self-dm", "b-solo-1", "c-real-group"].sort(),
      );

      // The list filter still honors an explicitly set hidden_at.
      await sql`UPDATE conversations SET hidden_at = now() WHERE id = 'a-phantom'`;
      const listedAHidden = await listConversations(db, "0.0.91001");
      expect(listedAHidden.conversations.map((c) => c.id).sort()).toEqual(
        ["a-general-channel", "a-solo-group"].sort(),
      );

      // Re-running 0013 keeps a single validated length constraint.
      const nameMigration = await readFile(
        path.join(migrationsDir, "0013_conversation_name.sql"),
        "utf8",
      );
      await sql.begin(async (tx) => {
        await tx.unsafe(nameMigration);
      });
      const constraints = await sql`SELECT convalidated FROM pg_constraint
        WHERE conname = 'conversations_name_length_check' AND conrelid = 'conversations'::regclass`;
      expect(constraints).toHaveLength(1);
      expect(constraints[0]?.convalidated).toBe(true);

      // Re-running the schema-only migration is idempotent and changes no rows.
      await sql.unsafe(migrationBody);
      const rerun = await sql`SELECT id, hidden_at FROM conversations WHERE id = 'a-solo-group'`;
      expect(rerun[0]?.hidden_at).toBeNull();
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
