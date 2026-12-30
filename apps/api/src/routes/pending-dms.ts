import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  PendingDmFlushedResponseSchema,
  PendingDmIdParamsSchema,
  PendingDmUpsertRequestSchema,
  PendingDmUpsertResponseSchema,
  PendingDmsListResponseSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import {
  listPendingDms,
  markPendingDmFlushed,
  upsertPendingDm,
} from "../pending-dms/service.js";

export const pendingDmRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/pending-dms",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: PendingDmUpsertRequestSchema,
        response: { 200: PendingDmUpsertResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`pending-dm-upsert:${caller}`, 60, 60_000);
      return upsertPendingDm(opts.db, caller, request.body.recipient, request.body.count);
    },
  );

  typed.get(
    "/v1/pending-dms",
    {
      preHandler: guards.requireAccess,
      schema: {
        response: { 200: PendingDmsListResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`pending-dm-list:${caller}`, 120, 60_000);
      return listPendingDms(opts.db, caller);
    },
  );

  typed.post(
    "/v1/pending-dms/:id/flushed",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: PendingDmIdParamsSchema,
        response: { 200: PendingDmFlushedResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`pending-dm-flush:${caller}`, 120, 60_000);
      return markPendingDmFlushed(opts.db, caller, request.params.id);
    },
  );
};
