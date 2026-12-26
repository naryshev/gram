import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { migrate } from "./db/migrate.js";
import { buildServer } from "./server.js";

const config = loadConfig();
await migrate(config.databaseUrl);
const { db, sql } = createDb(config.databaseUrl);
const app = await buildServer(config, db);

const shutdown = async () => {
  await app.close();
  await sql.end({ timeout: 5 });
};

process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().then(() => process.exit(0));
});

await app.listen({ host: config.host, port: config.port });
