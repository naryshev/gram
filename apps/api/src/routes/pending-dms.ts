import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  PendingDmDismissResponseSchema,
  PendingDmFlushedResponseSchema,
  PendingDmIdParamsSchema,
  PendingDmSenderParamsSchema,
  PendingDmUpsertRequestSchema,
  PendingDmUpsertResponseSchema,
  PendingDmsListResponseSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import type { ApiRuntime } from "../runtime.js";
import {
  dismissIncomingPendingDm,
  listPendingDms,
  markPendingDmFlushed,
  upsertPendingDm,
} from "../pending-dms/service.js";

/** Per-IP limit for pending-DM writes (upsert + dismiss), keyed on request.ip (trustProxy-aware). */
export const PENDING_DM_IP_WRITE_LIMIT = 120;
export const PENDING_DM_IP_WRITE_WINDOW_MS = 60 * 60 * 1000;

export const pendingDmRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime?: ApiRuntime;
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
      rateLimiter.hit(`pending-dm-ip:${request.ip}`, PENDING_DM_IP_WRITE_LIMIT, PENDING_DM_IP_WRITE_WINDOW_MS);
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
      // Returns the caller's outgoing rows plus incoming metadata addressed to the caller.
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

  typed.post(
    "/v1/pending-dms/incoming/:sender/dismiss",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: PendingDmSenderParamsSchema,
        response: { 200: PendingDmDismissResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`pending-dm-ip:${request.ip}`, PENDING_DM_IP_WRITE_LIMIT, PENDING_DM_IP_WRITE_WINDOW_MS);
      rateLimiter.hit(`pending-dm-dismiss:${caller}`, 60, 60_000);
      // Note: user blocking does not exist in apps/api yet; if added later, record the block here too.
      const dismissed = await dismissIncomingPendingDm(opts.db, caller, request.params.sender);
      opts.runtime?.hub.publishAccountEvent(caller, { type: "chat_state", scope: "pending" });
      return dismissed;
    },
  );
};
