import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  BlobIdParamsSchema,
  BlobsCreateRequestSchema,
  BlobsCreateResponseSchema,
  ErrorBodySchema,
} from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { presignDownload, presignUpload } from "../blobs/service.js";
import { rateLimiter } from "../rate-limit.js";

export const blobRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  const create = async (request: {
    device?: { account: string };
    body: {
      size: number;
      sha256: string;
      purpose: "body" | "mls" | "attachment";
      conversationId?: string;
    };
  }) => {
    rateLimiter.hit(`blob:${request.device!.account}`, 30, 60_000);
    return presignUpload(opts.db, opts.runtime.blobs, opts.config, request.device!.account, request.body);
  };

  typed.post(
    "/v1/blobs",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: BlobsCreateRequestSchema,
        response: { 200: BlobsCreateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => create(request),
  );

  typed.post(
    "/v1/blobs/presign-upload",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: BlobsCreateRequestSchema,
        response: { 200: BlobsCreateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => create(request),
  );

  typed.get(
    "/v1/blobs/:blobId",
    {
      preHandler: guards.requireAccess,
      schema: { params: BlobIdParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`blob-download:${request.device!.account}`, 60, 60_000);
      const url = await presignDownload(
        opts.db,
        opts.runtime.blobs,
        request.params.blobId,
        request.device!.account,
      );
      return reply.redirect(url);
    },
  );

  typed.get(
    "/v1/blobs/:blobId/presign-download",
    {
      preHandler: guards.requireAccess,
      schema: { params: BlobIdParamsSchema },
    },
    async (request) => {
      rateLimiter.hit(`blob-download:${request.device!.account}`, 60, 60_000);
      const downloadUrl = await presignDownload(
        opts.db,
        opts.runtime.blobs,
        request.params.blobId,
        request.device!.account,
      );
      return { blobId: request.params.blobId, downloadUrl };
    },
  );
};
