import { createRequire } from "node:module";

// sonic-boom (pino's destination) writes through the CJS fs module.
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { createRuntime } from "../src/runtime.js";
import { buildServer, sanitizeErrorForLog } from "../src/server.js";
import { generateDevice, signAuthText } from "./helpers.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";

const BASE_DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";
const LOG_DATABASE_URL = BASE_DATABASE_URL.replace(/\/[^/]+$/, "/gram_backend_fr_logs");

describe("friend request DB error log sanitization", () => {
  it("sanitizeErrorForLog strips Drizzle bind params", () => {
    const cause = Object.assign(new Error("forced"), { code: "23514", severity: "ERROR" });
    const err = Object.assign(
      new Error("Failed query: insert into friend_requests ...\nparams: id,SENTINEL_X,pending"),
      {
        query: "insert into friend_requests ...",
        params: ["id", "SENTINEL_X", "pending"],
        cause,
      },
    );
    const safe = JSON.stringify(sanitizeErrorForLog(err));
    expect(safe).not.toContain("SENTINEL_X");
    expect(safe).toContain("insert into friend_requests");
    expect(safe).toContain("23514");
    const plain = new Error("ordinary failure");
    expect(sanitizeErrorForLog(plain)).toBe(plain);
  });

  it("B2: a DB failure never logs the introMessage sentinel", async () => {
    const admin = createDb(BASE_DATABASE_URL);
    try {
      await admin.sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'gram_backend_fr_logs' AND pid <> pg_backend_pid()`.catch(
        () => undefined,
      );
      await admin.sql`DROP DATABASE IF EXISTS gram_backend_fr_logs`;
      await admin.sql`CREATE DATABASE gram_backend_fr_logs`;
    } finally {
      await admin.sql.end({ timeout: 5 });
    }
    await migrate(LOG_DATABASE_URL);
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-value-32bytes-min";
    process.env.EXPLORE_INDEXER_ENABLED = "false";
    const config = {
      ...loadConfig({ ...process.env, DATABASE_URL: LOG_DATABASE_URL }),
      logLevel: "info",
    };
    const { db, sql } = createDb(LOG_DATABASE_URL);
    const chunks: string[] = [];
    const runtime = await createRuntime(config, db, { mirror: new MemoryMirrorFetcher() });
    const app = await buildServer(config, db, runtime);
    // Pino writes via fs.writeSync on fd 1; capture there.
    await app.ready();
    const sentinel = "PII_INTRO_SENTINEL_9c1e";
    const originalWrite = fs.writeSync;
    const originalFsWrite = fs.write;
    const originalStdout = process.stdout.write;
    const originalStderr = process.stderr.write;
    const captureStream = (chunk: unknown) => {
      chunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"),
      );
      return true;
    };
    const capture = ((fd: number, data: unknown, ...rest: unknown[]) => {
      if (fd === 1 || fd === 2) {
        chunks.push(
          typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8"),
        );
        return typeof data === "string" ? Buffer.byteLength(data) : (data as Uint8Array).byteLength;
      }
      return (originalWrite as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof fs.writeSync;
    try {
      async function login(account: string): Promise<string> {
        const device = generateDevice();
        await sql`INSERT INTO accounts (account, network) VALUES (${account}, 'mainnet') ON CONFLICT DO NOTHING`;
        await sql`INSERT INTO devices (account, device_id, device_pk, status, inbox_topic) VALUES (${account}, ${device.deviceId}, ${device.devicePk}, 'active', '0.0.100')`;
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
        return (token.json() as { access: string }).access;
      }
      const access = await login("0.0.9301");
      await sql`
        CREATE OR REPLACE FUNCTION gram_test_fail_friend_insert() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'forced friend insert failure';
        END;
        $$ LANGUAGE plpgsql
      `;
      await sql`
        CREATE TRIGGER gram_test_fail_friend_insert
        BEFORE INSERT ON friend_requests
        FOR EACH ROW EXECUTE FUNCTION gram_test_fail_friend_insert()
      `;
      fs.writeSync = capture;
      fs.write = ((fd: number, data: unknown, ...rest: unknown[]) => {
        if (fd === 1 || fd === 2) {
          chunks.push(
            typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("utf8"),
          );
          const cb = rest.find((item) => typeof item === "function") as
            ((err: null, written: number, buf: unknown) => void) | undefined;
          const n =
            typeof data === "string" ? Buffer.byteLength(data) : (data as Uint8Array).byteLength;
          if (cb) queueMicrotask(() => cb(null, n, data));
          return undefined;
        }
        return (originalFsWrite as (...args: unknown[]) => unknown)(fd, data, ...rest);
      }) as typeof fs.write;
      process.stdout.write = captureStream as typeof process.stdout.write;
      process.stderr.write = captureStream as typeof process.stderr.write;
      const res = await app.inject({
        method: "POST",
        url: "/v1/friend-requests",
        headers: { authorization: `Bearer ${access}` },
        payload: { toAccount: "0.0.9302", introMessage: sentinel },
      });
      // Let async log writes flush while capture is still installed.
      await new Promise((resolve) => setTimeout(resolve, 200));
      fs.writeSync = originalWrite;
      fs.write = originalFsWrite;
      process.stdout.write = originalStdout;
      process.stderr.write = originalStderr;
      expect(res.statusCode).toBe(500);
      const output = chunks.join("");
      expect(output).toContain("unhandled error");
      expect(output).not.toContain(sentinel);
    } finally {
      fs.writeSync = originalWrite;
      fs.write = originalFsWrite;
      process.stdout.write = originalStdout;
      process.stderr.write = originalStderr;
      await app.close();
      await sql.end({ timeout: 5 });
      const cleanup = createDb(BASE_DATABASE_URL);
      try {
        await cleanup.sql`DROP DATABASE IF EXISTS gram_backend_fr_logs`;
      } finally {
        await cleanup.sql.end({ timeout: 5 });
      }
    }
  });
});
