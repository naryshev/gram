import { appRegistryRoutes } from "./apps/routes.js";
import { AppReverifyWorker } from "./apps/registry-service.js";
import type { DomainProofFetch } from "./apps/crypto.js";
import { secureDomainProofFetch } from "./apps/domain-fetch.js";
import Fastify, { type FastifyServerOptions } from "fastify";
import cors, { type FastifyCorsOptions } from "@fastify/cors";
import swagger from "@fastify/swagger";
import websocket from "@fastify/websocket";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "@fastify/type-provider-zod";
import { ErrorCode } from "@gram/api-client";
import { ZodError } from "zod";
import type { ApiConfig } from "./config.js";
import type { Database } from "./db/client.js";
import { EphemeralCleanupWorker } from "./db/cleanup.js";
import { HttpError, retryAfterSeconds, sendError, zodToHttpError } from "./errors.js";
import { authRoutes } from "./routes/auth.js";
import { walletSigninRoutes } from "./routes/wallet-signin.js";
import { DeviceCapError } from "./auth/wallet-signin.js";
import { blobRoutes } from "./routes/blobs.js";
import { deviceRoutes } from "./routes/devices.js";
import { diagnosticRoutes, enforceDiagnosticsSunset } from "./routes/diagnostics.js";
import { exploreRoutes } from "./routes/explore.js";
import { friendRequestRoutes } from "./routes/friend-requests.js";
import { pendingDmRoutes } from "./routes/pending-dms.js";
import { readReceiptsRoutes } from "./routes/read-receipts.js";
import { typingIndicatorsRoutes } from "./routes/typing-indicators.js";
import { chatStateRoutes } from "./routes/chat-state.js";
import { inviteRoutes } from "./routes/invites.js";
import { keyPackageRoutes } from "./routes/keypackages.js";
import { topicRoutes } from "./routes/topics.js";
import { verifyRoutes } from "./routes/verify.js";
import { wsRoutes } from "./routes/ws.js";
import { RelayTopicNotFoundError } from "./relay/postgres-relay.js";
import { createRuntime, type ApiRuntime } from "./runtime.js";

const WS_MAX_PAYLOAD_BYTES = 16 * 1024;

interface SafeLoggedError {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  constraint?: string;
  query?: string;
  cause?: SafeLoggedError;
}

function stripBindParams(text: string): string {
  // DrizzleQueryError messages are "Failed query: <sql>\nparams: <bound values>".
  const index = text.search(/\nparams: /);
  return index === -1 ? text : text.slice(0, index);
}

function isDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if ("query" in record && "params" in record) return true;
  if (typeof record.message === "string" && /\nparams: /.test(record.message)) return true;
  if (
    typeof record.code === "string" &&
    /^[0-9A-Z]{5}$/.test(record.code) &&
    "severity" in record
  ) {
    return true;
  }
  return false;
}

/**
 * Build a log-safe view of an error. Database/Drizzle errors carry bound
 * parameter values (e.g. friend-request intro messages) in `message`, `stack`,
 * and `params`; those are never logged. Only name, SQL text, Postgres
 * code/constraint, and a sanitized cause chain are kept.
 */
export function sanitizeErrorForLog(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error) && (!error || typeof error !== "object")) return error;
  const record = error as Record<string, unknown> & { cause?: unknown };
  const dbLike =
    isDatabaseError(error) ||
    (record.cause !== undefined && depth < 5 && chainHasDatabaseError(record.cause, depth + 1));
  if (!dbLike && depth === 0) return error;
  const safe: SafeLoggedError = {
    name: typeof record.name === "string" ? record.name : "Error",
    message: stripBindParams(typeof record.message === "string" ? record.message : String(error)),
  };
  if (typeof record.stack === "string") safe.stack = stripBindParams(record.stack);
  if (typeof record.code === "string") safe.code = record.code;
  const constraint = record.constraint_name ?? record.constraint;
  if (typeof constraint === "string") safe.constraint = constraint;
  if (typeof record.query === "string") safe.query = record.query;
  if (record.cause !== undefined && depth < 5) {
    safe.cause = sanitizeErrorForLog(record.cause, depth + 1) as SafeLoggedError;
  }
  return safe;
}

function chainHasDatabaseError(error: unknown, depth: number): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if (isDatabaseError(error)) return true;
  return chainHasDatabaseError((error as { cause?: unknown }).cause, depth + 1);
}

export function sanitizeLogUrl(url: string): string {
  return url.replace(/([?&]ticket=)[^&]*/gi, "$1[redacted]");
}

function appendVaryHeader(existing: unknown, value: string): string {
  if (typeof existing !== "string" || existing.trim().length === 0) {
    return value;
  }
  const parts = existing
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (!parts.some((item) => item.toLowerCase() === value.toLowerCase())) {
    parts.push(value);
  }
  return parts.join(", ");
}

function requestErrorSource(request: { body: unknown; params: unknown; query: unknown }): unknown {
  const parts = [request.params, request.body, request.query].filter(
    (part) => part !== undefined && part !== null,
  );
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  return Object.assign({}, ...parts.filter((part) => typeof part === "object"));
}

const redactPaths = [
  "req.headers.authorization",
  "req.headers.cookie",
  "req.headers.user-agent",
  "req.headers['user-agent']",
  "req.headers['x-forwarded-for']",
  "req.headers['x-real-ip']",
  "req.headers['cf-connecting-ip']",
  "req.headers['true-client-ip']",
  "req.headers['x-vercel-forwarded-for']",
  "req.remoteAddress",
  "req.ip",
  "access",
  "refresh",
  "sig",
  "signature",
  "deviceSignature",
  "devicePubKey",
  "nonce",
  "*.signature",
  "*.deviceSignature",
  "*.devicePubKey",
  "*.nonce",
  "token",
  "ticket",
  "jwt",
  "devicePk",
  "envelope",
  "payload",
  "packages",
  "blob",
  "introMessage",
  "*.introMessage",
  "intro_message",
  "*.intro_message",
  "opaqueMarker",
  "*.opaqueMarker",
  "opaque_marker",
  "keys",
  "password",
  "secret",
  "*.access",
  "*.refresh",
  "*.sig",
  "*.ticket",
  "*.authorization",
];

export async function buildServer(
  config: ApiConfig,
  db: Database,
  runtime?: ApiRuntime,
  options?: { domainProofFetch?: DomainProofFetch },
) {
  const fastifyOptions: FastifyServerOptions = {
    // Pass the configured value through unchanged. Fastify 5 treats a numeric
    // hop count as fail-closed; do not wrap it in a custom hop callback.
    trustProxy: config.trustProxy as FastifyServerOptions["trustProxy"],
    logger: {
      level: config.logLevel,
      redact: { paths: redactPaths, censor: "[redacted]" },
      serializers: {
        req(request) {
          return {
            method: request.method,
            url: sanitizeLogUrl(request.url),
            hostname: request.hostname,
          };
        },
      },
    },
    bodyLimit: config.bodyLimit,
    keepAliveTimeout: 65_000,
  };
  const app = Fastify(fastifyOptions).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const allowedOrigins = new Set(config.corsOrigins);
  const defaultCors = {
    origin: (
      origin: string | null | undefined,
      callback: (error: Error | null, allow: boolean) => void,
    ) => {
      if (!origin || allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
    exposedHeaders: ["ETag", "Retry-After"],
  };
  app.addHook("onRequest", enforceDiagnosticsSunset);

  await app.register(cors, {
    delegator: async (request: { url: string }) => {
      const path = request.url.split("?")[0];
      if (path === "/v1/csp-report" || path === "/v1/frame-diag") {
        // Public, write-only diagnostics. Reporting API delivery uses CORS and
        // may come from the unknown or opaque origin that attempted to embed Gram.
        return {
          origin: "*",
          methods: ["POST", "OPTIONS"],
          allowedHeaders: ["Content-Type"],
          credentials: false,
        };
      }
      return defaultCors as unknown as FastifyCorsOptions;
    },
  });

  app.addHook("onSend", async (request, reply, payload) => {
    if (reply.statusCode === 429 && !reply.hasHeader("retry-after")) {
      reply.header("Retry-After", "1");
    }
    reply.header("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    if (request.url.startsWith("/v1/")) {
      const path = request.url.split("?", 1)[0]!;
      if (path === "/v1/directory" || path.startsWith("/v1/directory/")) {
        reply.header("Cache-Control", "private, no-store");
      } else if (!reply.getHeader("cache-control")) {
        reply.header("Cache-Control", "private, no-store");
      }
      reply.header("Vary", appendVaryHeader(reply.getHeader("vary"), "Authorization"));
    }
    return payload;
  });

  if (config.openApiEnabled) {
    await app.register(swagger, {
      openapi: {
        info: {
          title: "gram API",
          version: "1.0.0",
          description: "gram /v1 REST API. Generated from @gram/api-client schemas.",
        },
      },
      transform: jsonSchemaTransform,
    });
  }

  await app.register(websocket, {
    options: {
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (
      request.method === "POST" &&
      request.routeOptions.url === "/v1/auth/wallet/verify" &&
      !(error instanceof HttpError)
    ) {
      const e = error as { validation?: unknown; statusCode?: number; code?: string };
      if (
        e.statusCode !== 413 &&
        e.code !== "FST_ERR_CTP_BODY_TOO_LARGE" &&
        (error instanceof ZodError ||
          Boolean(e.validation) ||
          (typeof e.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429))
      ) {
        request.log.info({ reason: "invalid_request" }, "wallet sign-in failed");
        return sendError(reply, 401, "UNAUTHORIZED", "wallet sign-in failed");
      }
    }
    if (error instanceof DeviceCapError) {
      return reply.status(409).send({
        error: { code: error.code, message: error.message },
        ...(error.devices ? { devices: error.devices } : {}),
      });
    }
    if (error instanceof HttpError) {
      if (error.status === 429 && error.retryAt !== undefined) {
        reply.header("Retry-After", String(retryAfterSeconds(error.retryAt)));
      }
      return sendError(reply, error.status, error.code, error.message);
    }
    if (error instanceof RelayTopicNotFoundError) {
      return sendError(reply, 404, ErrorCode.NOT_FOUND, error.message);
    }
    if (error instanceof ZodError) {
      const mapped = zodToHttpError(error, requestErrorSource(request));
      return sendError(reply, mapped.status, mapped.code, mapped.message);
    }
    const err = error as {
      validation?: unknown;
      message?: string;
      statusCode?: number;
      code?: string;
    };
    if (err.statusCode === 413 || err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
      return sendError(reply, 413, ErrorCode.PAYLOAD_TOO_LARGE, "request body is too large");
    }
    if (
      err.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
      err.code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
      err.code === "FST_ERR_CTP_INVALID_BODY" ||
      err.code === "FST_ERR_CTP_PROTO_VIOLATION"
    ) {
      return sendError(reply, 400, ErrorCode.INVALID_REQUEST, "invalid JSON body");
    }
    if (err.validation) {
      const mapped = zodToHttpError(new ZodError([]), requestErrorSource(request));
      if (mapped.code === ErrorCode.INVALID_ACCOUNT) {
        return sendError(reply, 400, mapped.code, mapped.message);
      }
      return sendError(reply, 400, ErrorCode.INVALID_REQUEST, err.message ?? "invalid request");
    }
    request.log.error({ err: sanitizeErrorForLog(error) }, "unhandled error");
    return sendError(reply, 500, "INTERNAL", "internal error");
  });

  app.setNotFoundHandler((_request, reply) => sendError(reply, 404, ErrorCode.NOT_FOUND, "not found"));

  app.get("/healthz", async () => ({ ok: true }));

  if (config.openApiEnabled) {
    app.get("/v1/openapi.json", async () => app.swagger());
  }

  const resolved = runtime ?? (await createRuntime(config, db));

  await app.register(diagnosticRoutes);
  await app.register(authRoutes, { db, jwtSecret: config.jwtSecret });
  if (config.walletSigninV2Enabled) {
    await app.register(walletSigninRoutes, {
      db,
      jwtSecret: config.jwtSecret,
      runtime: resolved,
      config,
    });
  }
  await app.register(deviceRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(keyPackageRoutes, { db, jwtSecret: config.jwtSecret });
  await app.register(topicRoutes, {
    db,
    jwtSecret: config.jwtSecret,
    runtime: resolved,
    config,
  });
  await app.register(blobRoutes, {
    db,
    jwtSecret: config.jwtSecret,
    runtime: resolved,
    config,
  });
  await app.register(inviteRoutes, { db, runtime: resolved, jwtSecret: config.jwtSecret });
  await app.register(wsRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(exploreRoutes, { db, config, mirror: resolved.mirror });
  await app.register(friendRequestRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(pendingDmRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(readReceiptsRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(typingIndicatorsRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  await app.register(chatStateRoutes, { db, jwtSecret: config.jwtSecret, runtime: resolved });
  if (config.verifyEnabled) {
    if (!resolved.fakeRelay) {
      throw new Error("GRAM_VERIFY requires the development fake HCS relay");
    }
    await app.register(verifyRoutes, { runtime: resolved });
  }

  app.get("/v1/capabilities", async () => ({ messagingApps: config.messagingAppsEnabled }));

  let reverifyWorker: AppReverifyWorker | null = null;
  if (config.messagingAppsEnabled) {
    await app.register(appRegistryRoutes, {
      db,
      jwtSecret: config.jwtSecret,
      runtime: resolved,
      config,
      domainProofFetch: options?.domainProofFetch,
    });
    reverifyWorker = new AppReverifyWorker(db, resolved, options?.domainProofFetch ?? secureDomainProofFetch);
    reverifyWorker.start();
  }

  const cleanupWorker = new EphemeralCleanupWorker(db, config.cleanupIntervalMs);
  cleanupWorker.start();

  if (config.exploreIndexerEnabled) {
    resolved.indexer.start();
  }

  app.addHook("onClose", async () => {
    cleanupWorker.stop();
    await reverifyWorker?.close();
    await resolved.indexer.stop();
    await resolved.relay.close();
  });

  return app;
}
