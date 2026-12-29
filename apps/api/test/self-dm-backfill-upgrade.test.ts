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

describe("0012_self_dm_backfill upgrade from 0000..0011", () => {
  afterAll(async () => {
    await dropUpgradeDatabase();
  });

  it("converts each account's oldest legacy 1-member group into a self-DM, hides duplicates without deleting rows, and is idempotent", async () => {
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

      // Seed accounts A, B, C, D
      await sql`INSERT INTO accounts (account, network) VALUES
        ('0.0.91001', 'mainnet'),
        ('0.0.91002', 'mainnet'),
        ('0.0.91003', 'mainnet'),
        ('0.0.91004', 'mainnet')`;

      // Account A: 3 legacy 1-member phantom groups (no existing self-DM)
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by, created_at) VALUES
        ('a-oldest', '0.0.1000021', 'group', '0.0.91001', '2026-12-27T10:00:00Z'),
        ('a-mid',    '0.0.1000025', 'group', '0.0.91001', '2026-12-28T10:00:00Z'),
        ('a-newest', '0.0.1000040', 'group', '0.0.91001', '2026-12-29T06:58:00Z')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('a-oldest', '0.0.91001', 'owner'),
        ('a-mid',    '0.0.91001', 'owner'),
        ('a-newest', '0.0.91001', 'owner')`;

      // Account B: already has a self-DM + 2 legacy 1-member groups
      await sql`INSERT INTO conversations (id, topic_id, kind, created_by, dm_pair_key, created_at) VALUES
        ('b-self-dm', '0.0.2000001', 'dm', '0.0.91002', '0.0.91002:0.0.91002', '2026-12-28T00:00:00Z'),
        ('b-dup-1',   '0.0.2000002', 'group', '0.0.91002', NULL, '2026-12-28T01:00:00Z'),
        ('b-dup-2',   '0.0.2000003', 'group', '0.0.91002', NULL, '2026-12-28T02:00:00Z')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('b-self-dm', '0.0.91002', 'owner'),
        ('b-dup-1',   '0.0.91002', 'owner'),
        ('b-dup-2',   '0.0.91002', 'owner')`;

      // Account C: 2-member group + server-backed 1-member group (neither should be touched)
      await sql`INSERT INTO servers (id, name, owner) VALUES ('srv-c', 'C Server', '0.0.91003')`;
      await sql`INSERT INTO conversations (id, topic_id, kind, server_id, created_by, created_at) VALUES
        ('c-real-group',   '0.0.3000001', 'group', NULL,    '0.0.91003', '2026-12-28T00:00:00Z'),
        ('c-server-group', '0.0.3000002', 'group', 'srv-c', '0.0.91003', '2026-12-28T01:00:00Z')`;
      await sql`INSERT INTO acl (conversation_id, account, role) VALUES
        ('c-real-group',   '0.0.91003', 'owner'),
        ('c-real-group',   '0.0.91004', 'member'),
        ('c-server-group', '0.0.91003', 'owner')`;

      // Apply 0012_self_dm_backfill.sql
      const migrationBody = await readFile(path.join(migrationsDir, "0012_self_dm_backfill.sql"), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(migrationBody);
        await tx`INSERT INTO schema_migrations (id) VALUES ('0012_self_dm_backfill.sql')`;
      });

      const db = drizzle(sql, { schema });

      // Account A: all 3 rows still present; oldest is self-DM, other 2 are hidden.
      const rowsA = await sql`SELECT id, kind, dm_pair_key, hidden_at FROM conversations WHERE created_by = '0.0.91001' ORDER BY created_at ASC`;
      expect(rowsA).toHaveLength(3);
      expect(rowsA[0]).toMatchObject({ id: "a-oldest", kind: "dm", dm_pair_key: "0.0.91001:0.0.91001", hidden_at: null });
      expect(rowsA[1]?.kind).toBe("group");
      expect(rowsA[1]?.hidden_at).not.toBeNull();
      expect(rowsA[2]?.kind).toBe("group");
      expect(rowsA[2]?.hidden_at).not.toBeNull();

      const listedA = await listConversations(db, "0.0.91001");
      expect(listedA.conversations.map((c) => ({ id: c.id, kind: c.kind }))).toEqual([
        { id: "a-oldest", kind: "dm" },
      ]);

      // Account B: existing self-DM untouched; both legacy duplicates hidden; all 3 rows preserved.
      const rowsB = await sql`SELECT id, kind, dm_pair_key, hidden_at FROM conversations WHERE created_by = '0.0.91002' ORDER BY created_at ASC`;
      expect(rowsB).toHaveLength(3);
      expect(rowsB[0]).toMatchObject({ id: "b-self-dm", kind: "dm", dm_pair_key: "0.0.91002:0.0.91002", hidden_at: null });
      expect(rowsB[1]?.hidden_at).not.toBeNull();
      expect(rowsB[2]?.hidden_at).not.toBeNull();

      const listedB = await listConversations(db, "0.0.91002");
      expect(listedB.conversations.map((c) => ({ id: c.id, kind: c.kind }))).toEqual([
        { id: "b-self-dm", kind: "dm" },
      ]);

      // Account C: 2-member group and server-backed group untouched.
      const rowsC = await sql`SELECT id, kind, dm_pair_key, hidden_at FROM conversations WHERE created_by = '0.0.91003' ORDER BY created_at ASC`;
      expect(rowsC).toHaveLength(2);
      expect(rowsC.every((r) => r.kind === "group" && r.hidden_at === null && r.dm_pair_key === null)).toBe(true);

      // Re-running 0012 is idempotent.
      await sql.unsafe(migrationBody);
      const listedA2 = await listConversations(db, "0.0.91001");
      expect(listedA2.conversations.map((c) => c.id)).toEqual(["a-oldest"]);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
