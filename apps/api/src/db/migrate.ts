import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { DEV_DATABASE_URL } from "../config.js";

const migrationsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

export async function migrate(databaseUrl: string): Promise<string[]> {
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  const applied: string[] = [];
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
    for (const file of files) {
      const existing = await sql`SELECT id FROM schema_migrations WHERE id = ${file}`;
      if (existing.length > 0) continue;
      const body = await readFile(path.join(migrationsDir, file), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO schema_migrations (id) VALUES (${file})`;
      });
      applied.push(file);
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  return applied;
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectRun) {
  const allowDevFallbacks =
    process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
  const databaseUrl = process.env.DATABASE_URL ?? (allowDevFallbacks ? DEV_DATABASE_URL : undefined);
  if (!databaseUrl) {
    throw new Error("missing required env DATABASE_URL");
  }
  const applied = await migrate(databaseUrl);
  if (applied.length === 0) {
    console.log("migrations: already up to date");
  } else {
    console.log(`migrations: applied ${applied.join(", ")}`);
  }
}
