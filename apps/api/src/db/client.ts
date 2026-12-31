import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Database = ReturnType<typeof createDb>["db"];
export type DbExecutor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export function createDb(databaseUrl: string) {
  const sql = postgres(databaseUrl, {
    max: 20,
    idle_timeout: 20,
    connect_timeout: 10,
    max_lifetime: 1800,
    onnotice: () => undefined,
  });
  const db = drizzle(sql, { schema });
  return { db, sql };
}
