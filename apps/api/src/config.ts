export const DEV_JWT_SECRET = "dev-only-change-me-to-a-long-random-secret";
export const DEV_DATABASE_URL = "postgres://gram:gram@127.0.0.1:5432/gram";
const MIN_JWT_SECRET_BYTES = 32;

export interface ApiConfig {
  host: string;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  logLevel: string;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKey: string;
    secretKey: string;
  };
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const allowDevFallbacks = isDevLike(env);
  const databaseUrl = required(
    env,
    "DATABASE_URL",
    allowDevFallbacks ? DEV_DATABASE_URL : undefined,
  );
  const jwtSecret = required(env, "JWT_SECRET", allowDevFallbacks ? DEV_JWT_SECRET : undefined);

  if (!allowDevFallbacks) {
    if (jwtSecret === DEV_JWT_SECRET) {
      throw new Error("JWT_SECRET must not use the development placeholder");
    }
    if (Buffer.byteLength(jwtSecret, "utf8") < MIN_JWT_SECRET_BYTES) {
      throw new Error("JWT_SECRET must be at least 32 bytes");
    }
  }

  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? "3000"),
    databaseUrl,
    jwtSecret,
    logLevel: env.LOG_LEVEL ?? "info",
    s3: {
      endpoint: env.S3_ENDPOINT ?? "http://127.0.0.1:9000",
      region: env.S3_REGION ?? "us-east-1",
      bucket: env.S3_BUCKET ?? "gram-blobs",
      accessKey: env.S3_ACCESS_KEY ?? "gram",
      secretKey: env.S3_SECRET_KEY ?? "gramgram",
    },
  };
}
