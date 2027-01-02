import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ErrorBodySchema,
  HistoryBackupChunkParamsSchema,
  HistoryBackupDeviceWrapKeysResponseSchema,
  HistoryBackupGetChunkResponseSchema,
  HistoryBackupGetWrapperResponseSchema,
  HistoryBackupListChunksResponseSchema,
  HistoryBackupListWrappersResponseSchema,
  HistoryBackupMetadataSchema,
  HistoryBackupPutChunkRequestSchema,
  HistoryBackupPutMetadataRequestSchema,
  HistoryBackupPutWrapperRequestSchema,
  HistoryBackupChunkRefSchema,
  HistoryBackupWrapperRefSchema,
  HistoryBackupWrapKeyRequestSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { ifNoneMatchSatisfied } from "../conversations/get-avatar.js";
import { rateLimiter } from "../rate-limit.js";
import {
  deleteHistoryBackup,
  getHistoryBackup,
  getHistoryBackupChunk,
  getHistoryBackupWrapper,
  historyBackupEtag,
  listHistoryBackupChunks,
  listHistoryBackupWrapKeys,
  listHistoryBackupWrappers,
  putHistoryBackupChunk,
  putHistoryBackupEnabled,
  putHistoryBackupWrapKey,
  putHistoryBackupWrapper,
} from "../history-backup/service.js";

function limit(device: { account: string; deviceId: string }, kind: "read" | "write"): void {
  rateLimiter.hit(
    `history-backup-${kind}:` + JSON.stringify([device.account, device.deviceId]),
    kind === "read" ? 120 : 60,
    60_000,
  );
}

export const historyBackupRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.get(
    "/v1/me/history-backup",
    { preHandler: guards.requireAccess, schema: { response: { 200: HistoryBackupMetadataSchema, 304: HistoryBackupMetadataSchema, 401: ErrorBodySchema } } },
    async (request, reply) => {
      limit(request.device!, "read");
      const meta = await getHistoryBackup(opts.db, request.device!.account);
      const etag = historyBackupEtag(meta);
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return meta;
      }
      return meta;
    },
  );

  typed.put(
    "/v1/me/history-backup",
    {
      preHandler: guards.requireAccess,
      schema: { body: HistoryBackupPutMetadataRequestSchema, response: { 200: HistoryBackupMetadataSchema } },
    },
    async (request) => {
      limit(request.device!, "write");
      return putHistoryBackupEnabled(opts.db, request.device!.account, request.body.enabled);
    },
  );

  typed.delete(
    "/v1/me/history-backup",
    { preHandler: guards.requireAccess },
    async (request, reply) => {
      limit(request.device!, "write");
      await deleteHistoryBackup(opts.db, opts.runtime.blobs, request.device!.account);
      return reply.status(204).send();
    },
  );

  typed.put(
    "/v1/me/history-backup/chunks",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 2 * 1024 * 1024,
      schema: { body: HistoryBackupPutChunkRequestSchema, response: { 200: HistoryBackupChunkRefSchema } },
    },
    async (request) => {
      limit(request.device!, "write");
      return putHistoryBackupChunk(opts.db, opts.runtime.blobs, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/me/history-backup/chunks",
    { preHandler: guards.requireAccess, schema: { response: { 200: HistoryBackupListChunksResponseSchema, 304: HistoryBackupListChunksResponseSchema } } },
    async (request, reply) => {
      limit(request.device!, "read");
      const listed = await listHistoryBackupChunks(opts.db, request.device!.account);
      const etag = `"chunks:${listed.chunks.map((chunk) => chunk.chunkId).join(",")}"`;
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return listed;
      }
      return listed;
    },
  );

  typed.get(
    "/v1/me/history-backup/chunks/:chunkId",
    {
      preHandler: guards.requireAccess,
      schema: { params: HistoryBackupChunkParamsSchema, response: { 200: HistoryBackupGetChunkResponseSchema, 304: HistoryBackupGetChunkResponseSchema } },
    },
    async (request, reply) => {
      limit(request.device!, "read");
      const chunk = await getHistoryBackupChunk(
        opts.db,
        opts.runtime.blobs,
        request.device!.account,
        request.params.chunkId,
      );
      const etag = `"${chunk.chunkId}"`;
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return chunk;
      }
      return chunk;
    },
  );

  typed.put(
    "/v1/me/history-backup/wrappers",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 2 * 1024 * 1024,
      schema: { body: HistoryBackupPutWrapperRequestSchema, response: { 200: HistoryBackupWrapperRefSchema } },
    },
    async (request) => {
      limit(request.device!, "write");
      return putHistoryBackupWrapper(opts.db, opts.runtime.blobs, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/me/history-backup/wrappers",
    { preHandler: guards.requireAccess, schema: { response: { 200: HistoryBackupListWrappersResponseSchema, 304: HistoryBackupListWrappersResponseSchema } } },
    async (request, reply) => {
      limit(request.device!, "read");
      const listed = await listHistoryBackupWrappers(opts.db, request.device!.account);
      const etag = `"wrappers:${listed.wrappers.map((item) => item.wrapperId).join(",")}"`;
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return listed;
      }
      return listed;
    },
  );

  typed.get(
    "/v1/me/history-backup/wrappers/:chunkId",
    {
      preHandler: guards.requireAccess,
      schema: { params: HistoryBackupChunkParamsSchema, response: { 200: HistoryBackupGetWrapperResponseSchema, 304: HistoryBackupGetWrapperResponseSchema } },
    },
    async (request, reply) => {
      limit(request.device!, "read");
      const wrapper = await getHistoryBackupWrapper(
        opts.db,
        opts.runtime.blobs,
        request.device!.account,
        request.params.chunkId,
      );
      const etag = `"${wrapper.wrapperId}"`;
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return wrapper;
      }
      return wrapper;
    },
  );

  typed.put(
    "/v1/me/history-backup/wrap-key",
    { preHandler: guards.requireAccess, schema: { body: HistoryBackupWrapKeyRequestSchema } },
    async (request, reply) => {
      limit(request.device!, "write");
      await putHistoryBackupWrapKey(
        opts.db,
        request.device!.account,
        request.device!.deviceId,
        request.body.wrapPk,
      );
      return reply.status(204).send();
    },
  );

  typed.get(
    "/v1/me/history-backup/wrap-keys",
    { preHandler: guards.requireAccess, schema: { response: { 200: HistoryBackupDeviceWrapKeysResponseSchema } } },
    async (request) => {
      limit(request.device!, "read");
      return listHistoryBackupWrapKeys(opts.db, request.device!.account);
    },
  );
};
