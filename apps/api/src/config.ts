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

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required env ${name}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  return {
    host: env.HOST ?? "0.0.0.0",
    port: Number(env.PORT ?? "3000"),
    databaseUrl: required("DATABASE_URL", "postgres://gram:gram@127.0.0.1:5432/gram"),
    jwtSecret: required("JWT_SECRET", "dev-only-change-me-to-a-long-random-secret"),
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
