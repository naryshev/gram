import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { DEV_DATABASE_URL } from "../src/config.js";

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../migrations",
);

function databaseUrlWithDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

describe("0014_conversation_pending_and_avatar upgrade", () => {
  it("applies cleanly on a DB migrated through 0013, is idempotent, and enforces constraints", async () => {
    const baseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
    const dbName = `gram_upgrade_0014_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
    const adminSql = postgres(baseUrl, { max: 1, onnotice: () => undefined });

    await adminSql.unsafe(`CREATE DATABASE "${dbName}"`);
    const sql = postgres(databaseUrlWithDb(baseUrl, dbName), { max: 1, onnotice: () => undefined });

    try {
      await sql`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;

      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
      const pre0014 = files.filter((f) => f < "0014_");
      expect(pre0014).toContain("0013_conversation_name.sql");

      for (const file of pre0014) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
        });
      }

      // Seed an existing named group before 0014
      await sql`
        INSERT INTO conversations (id, topic_id, kind, created_by, name)
        VALUES ('pre-0014-group', '0.0.4000001', 'group', '0.0.91001', 'Founders chat')
      `;
      await sql`
        INSERT INTO acl (conversation_id, account, role)
        VALUES ('pre-0014-group', '0.0.91001', 'owner')
      `;

      // Apply 0014 twice to verify idempotency
      const mig0014 = await readFile(
        path.join(migrationsDir, "0014_conversation_pending_and_avatar.sql"),
        "utf8",
      );
      await sql.begin(async (tx) => {
        await tx.unsafe(mig0014);
        await tx`INSERT INTO schema_migrations (id) VALUES ('0014_conversation_pending_and_avatar.sql')`;
      });
      await sql.unsafe(mig0014);

      // Existing row preserved with avatar = null
      const rows = await sql`SELECT id, name, avatar FROM conversations WHERE id = 'pre-0014-group'`;
      expect(rows).toEqual([{ id: "pre-0014-group", name: "Founders chat", avatar: null }]);

      // Pending insert works and enforces native account CHECK + UNIQUE(conversation_id, account)
      await sql`
        INSERT INTO conversation_pending_members (conversation_id, account, invited_by)
        VALUES ('pre-0014-group', '0.0.91002', '0.0.91001')
      `;
      await expect(
        sql`
          INSERT INTO conversation_pending_members (conversation_id, account, invited_by)
          VALUES ('pre-0014-group', '0.0.91002', '0.0.91001')
        `,
      ).rejects.toMatchObject({ code: "23505" });
      await expect(
        sql`
          INSERT INTO conversation_pending_members (conversation_id, account, invited_by)
          VALUES ('pre-0014-group', '0xabc', '0.0.91001')
        `,
      ).rejects.toMatchObject({ code: "23514" });

      // Avatar length CHECK enforced
      await expect(
        sql`UPDATE conversations SET avatar = ${"x".repeat(55_001)} WHERE id = 'pre-0014-group'`,
      ).rejects.toMatchObject({ code: "23514" });

      // ON DELETE CASCADE cleans up pending members
      await sql`DELETE FROM acl WHERE conversation_id = 'pre-0014-group'`;
      await sql`DELETE FROM conversations WHERE id = 'pre-0014-group'`;
      const pendingAfter = await sql`SELECT * FROM conversation_pending_members WHERE conversation_id = 'pre-0014-group'`;
      expect(pendingAfter).toHaveLength(0);
    } finally {
      await sql.end({ timeout: 5 });
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminSql.end({ timeout: 5 });
    }
  });
});
