import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ErrorBodySchema,
  HistoryBackupChunkParamsSchema,
  HistoryBackupWrapperParamsSchema,
  HistoryBackupWrapperSlotParamsSchema,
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
  historyBackupListEtag,
  listHistoryBackupChunks,
  listHistoryBackupWrapKeys,
  listHistoryBackupWrappers,
  putHistoryBackupChunk,
  putHistoryBackupEnabled,
  putHistoryBackupWrapKey,
  putHistoryBackupWrapper,
  deleteHistoryBackupChunk,
  deleteHistoryBackupWrapper,
} from "../history-backup/service.js";

const BODY_LIMIT = 1_500_000;

function limit(device: { account: string; deviceId: string }, kind: "read" | "write"): void {
  rateLimiter.hit(
    `history-backup-${kind}:` + JSON.stringify([device.account, device.deviceId]),
    kind === "read" ? 120 : 60,
    60_000,
  );
  rateLimiter.hit(
    `history-backup-${kind}-account:` + device.account,
    kind === "read" ? 240 : 120,
    60_000,
  );
}

function accessThenLimit(
  guards: ReturnType<typeof createAuthGuards>,
  kind: "read" | "write",
) {
  return [
    guards.requireAccess,
    async (request: { device?: { account: string; deviceId: string } }) => {
      limit(request.device!, kind);
    },
  ];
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
    { preValidation: accessThenLimit(guards, "read"), schema: { response: { 200: HistoryBackupMetadataSchema, 304: HistoryBackupMetadataSchema, 401: ErrorBodySchema } } },
    async (request, reply) => {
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
      preValidation: accessThenLimit(guards, "write"),
      schema: { body: HistoryBackupPutMetadataRequestSchema, response: { 200: HistoryBackupMetadataSchema } },
    },
    async (request) => {
      return putHistoryBackupEnabled(opts.db, request.device!.account, request.body.enabled);
    },
  );

  typed.delete(
    "/v1/me/history-backup",
    { preValidation: accessThenLimit(guards, "write") },
    async (request, reply) => {
      await deleteHistoryBackup(opts.db, opts.runtime.blobs, request.device!.account);
      return reply.status(204).send();
    },
  );

  typed.put(
    "/v1/me/history-backup/chunks",
    {
      preValidation: accessThenLimit(guards, "write"),
      bodyLimit: BODY_LIMIT,
      schema: { body: HistoryBackupPutChunkRequestSchema, response: { 200: HistoryBackupChunkRefSchema } },
    },
    async (request) => {
      return putHistoryBackupChunk(opts.db, opts.runtime.blobs, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/me/history-backup/chunks",
    { preValidation: accessThenLimit(guards, "read"), schema: { response: { 200: HistoryBackupListChunksResponseSchema, 304: HistoryBackupListChunksResponseSchema } } },
    async (request, reply) => {
      const listed = await listHistoryBackupChunks(opts.db, request.device!.account);
      const etag = historyBackupListEtag(listed.chunks.map((chunk) => `${chunk.keyId}:${chunk.seq}:${chunk.chunkId}`));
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
      preValidation: accessThenLimit(guards, "read"),
      schema: { params: HistoryBackupChunkParamsSchema, response: { 200: HistoryBackupGetChunkResponseSchema, 304: HistoryBackupGetChunkResponseSchema } },
    },
    async (request, reply) => {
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

  typed.delete(
    "/v1/me/history-backup/chunks/:chunkId",
    {
      preValidation: accessThenLimit(guards, "write"),
      schema: { params: HistoryBackupChunkParamsSchema },
    },
    async (request, reply) => {
      await deleteHistoryBackupChunk(opts.db, opts.runtime.blobs, request.device!.account, request.params.chunkId);
      return reply.status(204).send();
    },
  );

  typed.put(
    "/v1/me/history-backup/wrappers/:slot",
    {
      preValidation: accessThenLimit(guards, "write"),
      bodyLimit: BODY_LIMIT,
      schema: {
        params: HistoryBackupWrapperSlotParamsSchema,
        body: HistoryBackupPutWrapperRequestSchema,
        response: { 200: HistoryBackupWrapperRefSchema },
      },
    },
    async (request) => {
      return putHistoryBackupWrapper(
        opts.db,
        opts.runtime.blobs,
        request.device!.account,
        request.params.slot,
        request.body,
        {
          ifMatch: typeof request.headers["if-match"] === "string" ? request.headers["if-match"] : undefined,
          ifNoneMatch:
            typeof request.headers["if-none-match"] === "string" ? request.headers["if-none-match"] : undefined,
        },
      );
    },
  );

  typed.get(
    "/v1/me/history-backup/wrappers",
    { preValidation: accessThenLimit(guards, "read"), schema: { response: { 200: HistoryBackupListWrappersResponseSchema, 304: HistoryBackupListWrappersResponseSchema } } },
    async (request, reply) => {
      const listed = await listHistoryBackupWrappers(opts.db, request.device!.account);
      const etag = historyBackupListEtag(listed.wrappers.map((item) => `${item.seq}:${item.wrapperId}`));
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return listed;
      }
      return listed;
    },
  );

  typed.get(
    "/v1/me/history-backup/wrappers/:wrapperId",
    {
      preValidation: accessThenLimit(guards, "read"),
      schema: { params: HistoryBackupWrapperParamsSchema, response: { 200: HistoryBackupGetWrapperResponseSchema, 304: HistoryBackupGetWrapperResponseSchema } },
    },
    async (request, reply) => {
      const wrapper = await getHistoryBackupWrapper(
        opts.db,
        opts.runtime.blobs,
        request.device!.account,
        request.params.wrapperId,
      );
      const etag = `"${wrapper.revision}"`;
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        reply.status(304);
        return wrapper;
      }
      return wrapper;
    },
  );

  typed.delete(
    "/v1/me/history-backup/wrappers/:slot",
    {
      preValidation: accessThenLimit(guards, "write"),
      schema: { params: HistoryBackupWrapperSlotParamsSchema },
    },
    async (request, reply) => {
      await deleteHistoryBackupWrapper(opts.db, opts.runtime.blobs, request.device!.account, request.params.slot);
      return reply.status(204).send();
    },
  );

  typed.put(
    "/v1/me/history-backup/wrap-key",
    { preValidation: accessThenLimit(guards, "write"), schema: { body: HistoryBackupWrapKeyRequestSchema } },
    async (request, reply) => {
      await putHistoryBackupWrapKey(
        opts.db,
        request.device!.account,
        request.device!.deviceId,
        request.body.wrapPk,
        request.body.wrapSig,
        request.body.keyId,
      );
      return reply.status(204).send();
    },
  );

  typed.get(
    "/v1/me/history-backup/wrap-keys",
    { preValidation: accessThenLimit(guards, "read"), schema: { response: { 200: HistoryBackupDeviceWrapKeysResponseSchema } } },
    async (request) => {
      return listHistoryBackupWrapKeys(opts.db, request.device!.account);
    },
  );
};
