import Fastify from "fastify";
import swagger from "@fastify/swagger";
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
import { HttpError, sendError, zodToHttpError } from "./errors.js";
import { authRoutes } from "./routes/auth.js";

const redactPaths = [
  "req.headers.authorization",
  "req.headers.cookie",
  "access",
  "refresh",
  "sig",
  "token",
  "jwt",
  "devicePk",
  "envelope",
  "payload",
  "packages",
  "blob",
  "keys",
  "password",
  "secret",
  "*.access",
  "*.refresh",
  "*.sig",
  "*.authorization",
];

export async function buildServer(config: ApiConfig, db: Database) {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      redact: { paths: redactPaths, censor: "[redacted]" },
    },
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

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

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return sendError(reply, error.status, error.code, error.message);
    }
    if (error instanceof ZodError) {
      const mapped = zodToHttpError(error, request.body ?? request.params ?? request.query);
      return sendError(reply, mapped.status, mapped.code, mapped.message);
    }
    const err = error as { validation?: unknown; message?: string };
    if (err.validation) {
      const raw = request.body ?? request.params ?? request.query;
      const mapped = zodToHttpError(new ZodError([]), raw);
      if (mapped.code === ErrorCode.INVALID_ACCOUNT) {
        return sendError(reply, 400, mapped.code, mapped.message);
      }
      return sendError(reply, 400, ErrorCode.INVALID_REQUEST, err.message ?? "invalid request");
    }
    request.log.error({ err: error }, "unhandled error");
    return sendError(reply, 500, "INTERNAL", "internal error");
  });

  app.get("/healthz", async () => ({ ok: true }));

  app.get("/v1/openapi.json", async () => app.swagger());

  await app.register(authRoutes, { db, jwtSecret: config.jwtSecret });

  return app;
}
