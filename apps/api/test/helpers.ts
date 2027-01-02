import { ed25519 } from "@noble/curves/ed25519.js";
import { deriveDeviceId, encodeBase64Url } from "@gram/protocol";
import { loadConfig } from "../src/config.js";
import { createDb } from "../src/db/client.js";
import { migrate } from "../src/db/migrate.js";
import { accounts, devices } from "../src/db/schema.js";
import { createAuthGuards } from "../src/auth/middleware.js";
import { buildServer } from "../src/server.js";
import { createRuntime } from "../src/runtime.js";
import { rateLimiter } from "../src/rate-limit.js";
import { resetChunkIndex } from "../src/relay/cache.js";
import type { FakeHcsRelay } from "../src/relay/fake.js";
import type { MirrorFetcher } from "../src/explore/mirror.js";
import { MemoryMirrorFetcher } from "./fake-mirror.js";

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gram:gram@127.0.0.1:5432/gram";

export function generateDevice() {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    secretKey,
    publicKey,
    devicePk: encodeBase64Url(publicKey),
    deviceId: deriveDeviceId(publicKey),
  };
}

export function signAuthText(secretKey: Uint8Array, text: string): string {
  return encodeBase64Url(ed25519.sign(new TextEncoder().encode(text), secretKey));
}

export function generateAccountKey() {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    secretKey,
    publicKey,
    keyHex: Buffer.from(publicKey).toString("hex"),
  };
}

export function signWalletText(secretKey: Uint8Array, text: string): string {
  const prefixed = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
  return encodeBase64Url(ed25519.sign(prefixed, secretKey));
}

export async function issueAccess(
  ctx: Awaited<ReturnType<typeof setupApi>>,
  account: string,
  device: ReturnType<typeof generateDevice>,
) {
  await insertActiveDevice(ctx.db, account, device);
  const challenge = await ctx.app.inject({
    method: "POST",
    url: "/v1/auth/challenge",
    payload: { account, devicePk: device.devicePk },
  });
  const issued = challenge.json() as { nonce: string; text: string };
  const token = await ctx.app.inject({
    method: "POST",
    url: "/v1/auth/token",
    payload: {
      account,
      devicePk: device.devicePk,
      nonce: issued.nonce,
      sig: signAuthText(device.secretKey, issued.text),
    },
  });
  return token.json() as { access: string; refresh: string };
}

export async function setupApi(options?: {
  mirror?: MirrorFetcher;
  messagingAppsEnabled?: boolean;
  messagingAdminAccounts?: string[];
  domainProofFetch?: typeof fetch;
}) {
  process.env.NODE_ENV = "test";
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-value-32bytes-min";
  process.env.LOG_LEVEL = "silent";
  process.env.EXPLORE_INDEXER_ENABLED = "false";
  await migrate(TEST_DATABASE_URL);
  rateLimiter.reset();
  resetChunkIndex();
  const baseConfig = loadConfig();
  const config = {
    ...baseConfig,
    messagingAppsEnabled: options?.messagingAppsEnabled ?? baseConfig.messagingAppsEnabled,
    messagingAdminAccounts: options?.messagingAdminAccounts ?? baseConfig.messagingAdminAccounts,
  };
  const { db, sql } = createDb(TEST_DATABASE_URL);
  await sql.begin(async (tx) => {
    await tx.unsafe(
      "ALTER TABLE app_audit DISABLE TRIGGER app_audit_no_truncate; ALTER TABLE app_admin_audit DISABLE TRIGGER app_admin_audit_no_truncate",
    );
    await tx`
    TRUNCATE TABLE
      friend_requests,
      invite_redemptions,
      invites,
      server_members,
      channels,
      servers,
      device_conversations,
      acl,
      conversations,
      key_packages,
      device_prepares,
      devices,
      accounts,
      blobs,
      blob_usage,
      hcs_cache,
      idempotency,
      auth_challenges,
      wallet_signin_challenges,
      app_rate_limits,
      app_reverify_state,
      app_audit,
      app_admin_audit,
      app_api_keys,
      app_challenges,
      apps,
      refresh_tokens,
      push_subs,
      relay_state,
      relay_topics,
      ws_tickets,
      wallet_directory
    RESTART IDENTITY CASCADE
    `;
    await tx.unsafe(
      "ALTER TABLE app_audit ENABLE TRIGGER app_audit_no_truncate; ALTER TABLE app_admin_audit ENABLE TRIGGER app_admin_audit_no_truncate",
    );
  });
  const mirror = options?.mirror ?? new MemoryMirrorFetcher();
  const runtime = await createRuntime(config, db, { mirror });
  const app = await buildServer(config, db, runtime, {
    domainProofFetch: options?.domainProofFetch,
  });
  const guards = createAuthGuards(db, config.jwtSecret);
  app.get(
    "/__test/session",
    { preHandler: guards.requireAccess },
    async (request) => request.device,
  );
  await app.ready();
  return {
    app,
    db,
    sql,
    config,
    runtime,
    fakeRelay: runtime.fakeRelay as FakeHcsRelay,
    mirror: mirror as MemoryMirrorFetcher,
  };
}

export async function insertActiveDevice(
  db: Awaited<ReturnType<typeof setupApi>>["db"],
  account: string,
  device: ReturnType<typeof generateDevice>,
  status: "active" | "revoked" = "active",
) {
  await db.insert(accounts).values({ account, network: "mainnet" }).onConflictDoNothing();
  await db.insert(devices).values({
    account,
    deviceId: device.deviceId,
    devicePk: device.devicePk,
    status,
    inboxTopic: "0.0.100",
  });
}
