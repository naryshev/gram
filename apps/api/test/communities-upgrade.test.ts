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

describe("0015_communities upgrade", () => {
  it("applies cleanly on a DB migrated through 0014, is idempotent, and enforces constraints", async () => {
    const baseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
    const dbName = `gram_upgrade_0015_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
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
      const pre0015 = files.filter((f) => f < "0015_");
      expect(pre0015).toContain("0014_conversation_pending_and_avatar.sql");

      for (const file of pre0015) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
        });
      }

      // Seed existing server, conversation, and invite before 0015
      await sql`
        INSERT INTO servers (id, name, owner)
        VALUES ('pre-0015-srv', 'Legacy Server', '0.0.91001')
      `;
      await sql`
        INSERT INTO conversations (id, topic_id, kind, server_id, created_by, name)
        VALUES ('pre-0015-conv', '0.0.4000015', 'group', 'pre-0015-srv', '0.0.91001', 'General')
      `;
      await sql`
        INSERT INTO invites (code, server_id, expires_at, created_by)
        VALUES ('legacyinvitecode000015', 'pre-0015-srv', now() + interval '1 day', '0.0.91001')
      `;

      // Apply 0015 twice to verify idempotency
      const mig0015 = await readFile(path.join(migrationsDir, "0015_communities.sql"), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(mig0015);
        await tx`INSERT INTO schema_migrations (id) VALUES ('0015_communities.sql')`;
      });
      await sql.begin(async (tx) => {
        await tx.unsafe(mig0015);
      });

      const [srv] = await sql`
        SELECT avatar, announcements_conversation_id, general_conversation_id
        FROM servers WHERE id = 'pre-0015-srv'
      `;
      expect(srv).toEqual({
        avatar: null,
        announcements_conversation_id: null,
        general_conversation_id: null,
      });

      const [conv] = await sql`
        SELECT is_announcement FROM conversations WHERE id = 'pre-0015-conv'
      `;
      expect(conv?.is_announcement).toBe(false);

      const [inv] = await sql`
        SELECT auto_approve FROM invites WHERE code = 'legacyinvitecode000015'
      `;
      expect(inv?.auto_approve).toBe(false);

      // Avatar length constraint rejects > 55,000 chars
      await expect(
        sql`UPDATE servers SET avatar = ${"x".repeat(55_001)} WHERE id = 'pre-0015-srv'`,
      ).rejects.toThrow();

      // Description length constraint rejects > 500 chars
      await expect(
        sql`UPDATE servers SET description = ${"d".repeat(501)} WHERE id = 'pre-0015-srv'`,
      ).rejects.toThrow();
    } finally {
      await sql.end({ timeout: 5 });
      await adminSql.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await adminSql.end({ timeout: 5 });
    }
  });
  it("applies only 0015 when 0000-0014 and 0016-0017 are already applied", async () => {
    const baseUrl = process.env.DATABASE_URL ?? DEV_DATABASE_URL;
    const dbName = "gram_upgrade_gap_0015_" + Date.now() + "_" + Math.floor(Math.random() * 10_000);
    const url = databaseUrlWithDb(baseUrl, dbName);
    const adminSql = postgres(baseUrl, { max: 1, onnotice: () => undefined });
    await adminSql.unsafe('CREATE DATABASE "' + dbName + '"');
    const sql = postgres(url, { max: 1, onnotice: () => undefined });

    try {
      await sql.unsafe(
        "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      );
      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
      const alreadyApplied = files.filter(
        (f) => f < "0015_" || f === "0016_pending_dms.sql" || f === "0017_pending_dm_dismiss.sql",
      );
      expect(alreadyApplied).toContain("0016_pending_dms.sql");
      expect(alreadyApplied).toContain("0017_pending_dm_dismiss.sql");
      for (const file of alreadyApplied) {
        const body = await readFile(path.join(migrationsDir, file), "utf8");
        await sql.begin(async (tx) => {
          await tx.unsafe(body);
          await tx.unsafe("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
        });
      }

      await sql.unsafe(
        "INSERT INTO servers (id, name, owner) VALUES ('gap-srv', 'Existing Server', '0.0.91001')",
      );
      await sql.unsafe(
        "INSERT INTO pending_dms (id, sender_account, recipient_account, message_count, first_at, last_at, expires_at, dismissed_at) VALUES ('gap-dm', '0.0.91001', '0.0.91002', 1, now(), now(), now() + interval '1 day', now())",
      );

      const applied = await migrate(url);
      expect(applied).toEqual([
        "0015_communities.sql",
        "0018_realtime_indexes_and_receipts.sql",
        "0019_device_installation.sql",
        "0020_typing_indicators.sql",
        "0021_account_chat_state.sql",
        "0022_invite_target_conversation.sql",
        "0023_wallet_signin_v2.sql",
        "0024_history_backup.sql",
        "0025_history_backup_sweep.sql",
        "0026_history_backup_objects.sql",
        "0027_history_backup_attempt.sql",
        "0028_history_backup_slots.sql",
        "0029_history_backup_cas.sql",
        "0029b_history_backup_manifest_refs.sql",
      ]);

      const journal = await sql.unsafe<{ id: string }[]>(
        "SELECT id FROM schema_migrations ORDER BY id",
      );
      expect(journal.map((row) => row.id)).toEqual(files);

      const [srv] = await sql.unsafe(
        "SELECT name, avatar, announcements_conversation_id, general_conversation_id FROM servers WHERE id = 'gap-srv'",
      );
      expect({ ...srv }).toEqual({
        name: "Existing Server",
        avatar: null,
        announcements_conversation_id: null,
        general_conversation_id: null,
      });
      const dms = await sql.unsafe(
        "SELECT id, dismissed_at IS NOT NULL AS dismissed FROM pending_dms",
      );
      expect(dms.map((row) => ({ ...row }))).toEqual([{ id: "gap-dm", dismissed: true }]);

      expect(await migrate(url)).toEqual([]);
    } finally {
      await sql.end({ timeout: 5 });
      await adminSql.unsafe('DROP DATABASE IF EXISTS "' + dbName + '" WITH (FORCE)');
      await adminSql.end({ timeout: 5 });
    }
  });
});
