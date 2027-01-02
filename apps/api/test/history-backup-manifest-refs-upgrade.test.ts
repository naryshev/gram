import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { DEV_DATABASE_URL } from "../src/config.js";
import { migrate } from "../src/db/migrate.js";

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../migrations",
);

function databaseUrlWithDb(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

describe("0029b_history_backup_manifest_refs upgrade", () => {
  it("creates the refs table on a DB that already applied the old 0029", async () => {
    const baseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
    const dbName = "gram_upgrade_0029b_" + Date.now() + "_" + Math.floor(Math.random() * 10_000);
    const url = databaseUrlWithDb(baseUrl, dbName);
    const adminSql = postgres(baseUrl, { max: 1, onnotice: () => undefined });
    await adminSql.unsafe('CREATE DATABASE "' + dbName + '"');
    const sql = postgres(url, { max: 1, onnotice: () => undefined });

    try {
      await sql`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
      const throughOld0029 = files.filter((file) => file < "0029b_");
      expect(throughOld0029).toContain("0029_history_backup_cas.sql");
      expect(throughOld0029).not.toContain("0029b_history_backup_manifest_refs.sql");
      for (const file of throughOld0029) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
        });
      }

      const missing = await sql<{ exists: boolean }[]>`
        SELECT to_regclass('public.history_backup_manifest_refs') IS NOT NULL AS exists
      `;
      expect(missing[0]?.exists).toBe(false);

      await sql`
        INSERT INTO accounts (account, network) VALUES ('0.0.8401', 'mainnet')
      `;
      await sql`
        INSERT INTO history_backup_accounts (account) VALUES ('0.0.8401')
      `;
      await sql`
        INSERT INTO history_backup_chunks (account, chunk_id, key_id, seq, size, object_key)
        VALUES (
          '0.0.8401',
          'legacy-chunk',
          '11' || repeat('1', 30),
          1,
          16,
          'history-backup/0.0.8401/chunk/legacy-chunk/g1/legacy'
        )
      `;

      const ordered = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
      const casIndex = ordered.indexOf("0029_history_backup_cas.sql");
      const refsIndex = ordered.indexOf("0029b_history_backup_manifest_refs.sql");
      expect(casIndex).toBeGreaterThanOrEqual(0);
      expect(refsIndex).toBeGreaterThan(casIndex);
      for (const [index, file] of ordered.entries()) {
        if (file.startsWith("0030_")) expect(index).toBeGreaterThan(refsIndex);
      }

      const applied = await migrate(url);
      expect(applied[0]).toBe("0029b_history_backup_manifest_refs.sql");
      expect(applied).not.toContain("0029_history_backup_cas.sql");
      for (const file of applied) {
        if (file.startsWith("0030_")) {
          expect(applied.indexOf(file)).toBeGreaterThan(
            applied.indexOf("0029b_history_backup_manifest_refs.sql"),
          );
        }
      }

      const present = await sql<{ exists: boolean }[]>`
        SELECT to_regclass('public.history_backup_manifest_refs') IS NOT NULL AS exists
      `;
      expect(present[0]?.exists).toBe(true);

      const refs = await sql<{ generation: number; chunk_id: string }[]>`
        SELECT generation, chunk_id
        FROM history_backup_manifest_refs
        WHERE account = '0.0.8401'
      `;
      expect(refs.map((row) => ({ ...row }))).toEqual([{ generation: 0, chunk_id: "legacy-chunk" }]);
      expect(await migrate(url)).toEqual([]);
    } finally {
      await sql.end({ timeout: 5 });
      await adminSql.unsafe('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await adminSql.end({ timeout: 5 });
    }
  });

  it("applies 0029b after 0029 and before any 0030 on a fresh DB", async () => {
    const baseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
    const dbName = "gram_fresh_0029b_" + Date.now() + "_" + Math.floor(Math.random() * 10_000);
    const url = databaseUrlWithDb(baseUrl, dbName);
    const adminSql = postgres(baseUrl, { max: 1, onnotice: () => undefined });
    await adminSql.unsafe('CREATE DATABASE "' + dbName + '"');
    try {
      const applied = await migrate(url);
      const casIndex = applied.indexOf("0029_history_backup_cas.sql");
      const refsIndex = applied.indexOf("0029b_history_backup_manifest_refs.sql");
      expect(casIndex).toBeGreaterThanOrEqual(0);
      expect(refsIndex).toBeGreaterThan(casIndex);
      for (const [index, file] of applied.entries()) {
        if (file.startsWith("0030_")) expect(index).toBeGreaterThan(refsIndex);
      }
    } finally {
      await adminSql.unsafe('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await adminSql.end({ timeout: 5 });
    }
  });
});
