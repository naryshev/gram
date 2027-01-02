export const DEV_JWT_SECRET = "dev-only-change-me-to-a-long-random-secret";
export const DEV_DATABASE_URL = "postgres://gram:gram@127.0.0.1:5432/gram";
export const APP_ORIGIN = "https://app.usegram.app";
const MIN_JWT_SECRET_BYTES = 32;
const DEFAULT_BODY_LIMIT = 1_048_576;
const DEFAULT_BLOB_QUOTA = 50 * 1024 * 1024;

export type TrustProxySetting = boolean | number | string | string[];

export interface ApiConfig {
  host: string;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  logLevel: string;
  bodyLimit: number;
  trustProxy: TrustProxySetting;
  openApiEnabled: boolean;
  cleanupIntervalMs: number;
  corsOrigins: string[];
  directoryTopic: string | null;
  blobDailyQuotaBytes: number;
  relayMsgsPerMin: number;
  /** Wallet sign-in v2 issuance. Off until v1+v2 verifiers ship in web and protocol. */
  walletSigninV2Enabled: boolean;
  /** Domain pinned in the v2 sign-in message. Never taken from Origin. */
  walletSigninDomain: string;
  /** Messaging app registry routes. Off by default. */
  messagingAppsEnabled: boolean;
  messagingAdminAccounts: string[];
  rateLimitIpSecret: string;
  hcs: {
    live: boolean;
    backend: "hedera" | "postgres" | "fake";
    operatorId: string | null;
    operatorKey: string | null;
    mirrorUrl: string;
  };
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
    forcePathStyle: boolean;
  };
  blobStore: "s3" | "memory";
  exploreIndexerEnabled: boolean;
  exploreIndexerIntervalMs: number;
  exploreCacheTtlMs: number;
  /** Local verification fixture. Never enabled outside development/test. */
  verifyEnabled: boolean;
}

function isDevLike(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "development" || env.NODE_ENV === "test";
}

function required(env: NodeJS.ProcessEnv, name: string, fallback?: string): string {
  const value = env[name] ?? fallback;
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required env ${name}`);
  }
  return value;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: string): number {
  const raw = env[name] ?? fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a finite positive integer`);
  }
  return value;
}

function parseBooleanFlag(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return null;
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  return null;
}

function parseHcsLiveFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new Error('HCS_LIVE must be unset, "", "0", "false", "1", or "true"');
}

/**
 * Default trusts only loopback, link-local, and unique-local proxy peers, then
 * uses the rightmost untrusted X-Forwarded-For hop. Numeric hop counts are
 * passed through unchanged; Fastify 5 treats them as fail-closed.
 */
export const DEFAULT_TRUST_PROXY = "loopback,uniquelocal,linklocal";

function parseTrustProxy(value: string | undefined): TrustProxySetting {
  if (value === undefined) return DEFAULT_TRUST_PROXY;
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_TRUST_PROXY;
  const lower = trimmed.toLowerCase();
  if (lower === "false" || lower === "0" || lower === "no") return false;
  if (lower === "true") return true;
  if (/^[1-9][0-9]*$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (Number.isSafeInteger(hops) && hops > 0) return hops;
  }
  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return trimmed;
}

function parseOrigins(env: NodeJS.ProcessEnv, allowDevFallbacks: boolean): string[] {
  const extra = (env.CORS_ORIGINS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const origins = new Set<string>([APP_ORIGIN, ...extra]);
  if (allowDevFallbacks) {
    origins.add("http://localhost:5173");
    origins.add("http://127.0.0.1:5173");
    origins.add("http://localhost:3000");
  }
  return [...origins];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const allowDevFallbacks = isDevLike(env);
  const databaseUrl = required(
    env,
    "DATABASE_URL",
    allowDevFallbacks ? DEV_DATABASE_URL : undefined,
  );
  const jwtSecret = required(env, "JWT_SECRET", allowDevFallbacks ? DEV_JWT_SECRET : undefined);
  const verifyRequested = parseBooleanFlag(env.GRAM_VERIFY) === true;

  if (verifyRequested && !allowDevFallbacks) {
    throw new Error("GRAM_VERIFY is only allowed when NODE_ENV is development or test");
  }

  if (!allowDevFallbacks) {
    if (jwtSecret === DEV_JWT_SECRET) {
      throw new Error("JWT_SECRET must not use the development placeholder");
    }
    if (Buffer.byteLength(jwtSecret, "utf8") < MIN_JWT_SECRET_BYTES) {
      throw new Error("JWT_SECRET must be at least 32 bytes");
    }
  }

  if (!allowDevFallbacks) {
    const ipSecret = env.RATE_LIMIT_IP_SECRET?.trim();
    if (!ipSecret && parseBooleanFlag(env.MESSAGING_APPS_ENABLED) === true) {
      throw new Error("RATE_LIMIT_IP_SECRET is required in production");
    }
    if (ipSecret === jwtSecret || ipSecret === jwtSecret.trim()) {
      throw new Error("RATE_LIMIT_IP_SECRET must differ from JWT_SECRET");
    }
  }

  const operatorId = env.HEDERA_OPERATOR_ID?.trim() || null;
  const operatorKey = env.HEDERA_OPERATOR_KEY?.trim() || null;
  const hcsLiveRequested = parseHcsLiveFlag(env.HCS_LIVE);

  if (!allowDevFallbacks) {
    if (hcsLiveRequested && (!operatorId || !operatorKey)) {
      throw new Error("HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are required when HCS_LIVE is enabled");
    }
    if (env.BLOB_STORE === "memory") {
      throw new Error("MemoryBlobStore is not allowed in production");
    }
  }

  const live = hcsLiveRequested && Boolean(operatorId && operatorKey);
  const backend: ApiConfig["hcs"]["backend"] = live
    ? "hedera"
    : allowDevFallbacks
      ? "fake"
      : "postgres";

  if (!allowDevFallbacks && backend === "fake") {
    throw new Error("FakeHcsRelay is not allowed in production");
  }

  const blobStore = allowDevFallbacks
    ? env.BLOB_STORE === "s3"
      ? "s3"
      : "memory"
    : "s3";

  const s3 = {
    endpoint: required(env, "S3_ENDPOINT", allowDevFallbacks ? "http://127.0.0.1:9000" : undefined),
    region: env.S3_REGION ?? "us-east-1",
    bucket: required(env, "S3_BUCKET", allowDevFallbacks ? "gram-blobs" : undefined),
    accessKey: required(env, "S3_ACCESS_KEY", allowDevFallbacks ? "gram" : undefined),
    secretKey: required(env, "S3_SECRET_KEY", allowDevFallbacks ? "gramgram" : undefined),
    forcePathStyle: env.S3_FORCE_PATH_STYLE !== "0",
  };

  if (!allowDevFallbacks) {
    if (s3.accessKey === "gram" || s3.secretKey === "gramgram") {
      throw new Error("S3 credentials must not use development defaults in production");
    }
  }

  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? "3000"),
    databaseUrl,
    jwtSecret,
    logLevel: env.LOG_LEVEL ?? "info",
    bodyLimit: Number(env.BODY_LIMIT ?? String(DEFAULT_BODY_LIMIT)),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    openApiEnabled: parseBooleanFlag(env.OPENAPI_ENABLED) ?? allowDevFallbacks,
    cleanupIntervalMs: parsePositiveInt(env, "CLEANUP_INTERVAL_MS", String(15 * 60 * 1000)),
    corsOrigins: parseOrigins(env, allowDevFallbacks),
    directoryTopic: env.GRAM_DIRECTORY_TOPIC?.trim() || null,
    blobDailyQuotaBytes: Number(env.BLOB_DAILY_QUOTA_BYTES ?? String(DEFAULT_BLOB_QUOTA)),
    relayMsgsPerMin: Number(env.RELAY_MSGS_PER_MIN ?? "30"),
    walletSigninV2Enabled: parseBooleanFlag(env.WALLET_SIGNIN_V2_ENABLED) ?? false,
    walletSigninDomain: env.WALLET_SIGNIN_DOMAIN?.trim() || "app.usegram.app",
    messagingAppsEnabled: parseBooleanFlag(env.MESSAGING_APPS_ENABLED) ?? false,
    messagingAdminAccounts: (env.MESSAGING_ADMIN_ACCOUNTS ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter((a) => /^0\.0\.(0|[1-9][0-9]*)$/.test(a)),
    rateLimitIpSecret: env.RATE_LIMIT_IP_SECRET?.trim() || jwtSecret,
    hcs: {
      live,
      backend,
      operatorId,
      operatorKey,
      mirrorUrl: env.HEDERA_MIRROR_URL ?? "https://mainnet.mirrornode.hedera.com/api/v1",
    },
    s3,
    blobStore,
    exploreIndexerEnabled:
      parseBooleanFlag(env.EXPLORE_INDEXER_ENABLED) ?? !allowDevFallbacks,
    exploreIndexerIntervalMs: parsePositiveInt(env, "EXPLORE_INDEXER_INTERVAL_MS", "30000"),
    exploreCacheTtlMs: parsePositiveInt(env, "EXPLORE_CACHE_TTL_MS", String(15 * 60 * 1000)),
    verifyEnabled: verifyRequested && allowDevFallbacks,
  };
}
