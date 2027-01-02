import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  AdminAuditListResponseSchema,
  AdminDappActionRequestSchema,
  AdminDappApproveRequestSchema,
  AdminDappSenderClassRequestSchema,
  AdminDappsListQuerySchema,
  AdminDappsListResponseSchema,
  AdminNotifyChallengeRequestSchema,
  AdminNotifyChallengeResponseSchema,
  DappIdParamsSchema,
  DappRegisterRequestSchema,
  DappRegistryChallengeRequestSchema,
  DappRegistryChallengeResponseSchema,
  DappSchema,
  ErrorBodySchema,
  NotifyPaginationQuerySchema,
} from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import { createAuthGuards } from "../auth/middleware.js";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import type { DomainProofFetch } from "./crypto.js";
import { hitNotifyQuota } from "./quotas.js";
import {
  approveDapp,
  createAdminChallenge,
  createRegistryChallenge,
  getPublicDapp,
  isNotifyAdmin,
  listAdminAudit,
  listAdminDapps,
  notFoundError,
  registerDapp,
  rejectDapp,
  setDappSenderClass,
  suspendDapp,
} from "./registry-service.js";

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

export interface NotifyRoutesOptions {
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
  domainProofFetch?: DomainProofFetch;
}

export const notifyRoutes: FastifyPluginAsync<NotifyRoutesOptions> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);
  const fetchImpl = opts.domainProofFetch ?? fetch;

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      await guards.requireAccess(request, reply);
    } catch {
      throw notFoundError();
    }
    const account = request.device?.account;
    if (!account || !(await isNotifyAdmin(opts.db, opts.config, account))) {
      throw notFoundError();
    }
  }

  // Public registry routes
  typed.post(
    "/v1/notify/registry/challenge",
    {
      schema: {
        body: DappRegistryChallengeRequestSchema,
        response: { 200: DappRegistryChallengeResponseSchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:pub-challenge:${request.ip}`, 10, HOUR_MS);
      return createRegistryChallenge(opts.db, opts.config, request.body);
    },
  );

  typed.post(
    "/v1/notify/dapps",
    {
      schema: {
        body: DappRegisterRequestSchema,
        response: { 201: DappSchema, 401: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request, reply) => {
      await hitNotifyQuota(opts.db, `notify:pub-register:${request.ip}`, 10, HOUR_MS);
      const created = await registerDapp(opts.db, opts.runtime, request.body);
      return reply.status(201).send(created);
    },
  );

  typed.get(
    "/v1/notify/dapps/:dappId",
    {
      schema: {
        params: DappIdParamsSchema,
        response: { 200: DappSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      await hitNotifyQuota(opts.db, `notify:pub-read:${request.ip}`, 120, MIN_MS);
      return getPublicDapp(opts.db, request.params.dappId);
    },
  );

  // Admin routes (identical 404 for non-admins / unauthenticated)
  typed.get(
    "/v1/admin/notify/dapps",
    {
      preHandler: requireAdmin,
      schema: {
        querystring: AdminDappsListQuerySchema,
        response: { 200: AdminDappsListResponseSchema },
      },
    },
    async (request) => listAdminDapps(opts.db, request.query),
  );

  typed.get(
    "/v1/admin/notify/audit",
    {
      preHandler: requireAdmin,
      schema: {
        querystring: NotifyPaginationQuerySchema,
        response: { 200: AdminAuditListResponseSchema },
      },
    },
    async (request) => listAdminAudit(opts.db, request.query),
  );

  typed.post(
    "/v1/admin/notify/challenge",
    {
      preHandler: requireAdmin,
      schema: {
        body: AdminNotifyChallengeRequestSchema,
        response: { 200: AdminNotifyChallengeResponseSchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const account = request.device!.account;
      await hitNotifyQuota(opts.db, `notify:admin-write:${account}`, 60, MIN_MS);
      return createAdminChallenge(opts.db, account, request.body);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/approve",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappApproveRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return approveDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body, fetchImpl);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/reject",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappActionRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return rejectDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/suspend",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappActionRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, `notify:admin-write:${actor.account}`, 60, MIN_MS);
      return suspendDapp(opts.db, opts.runtime, actor, request.params.dappId, request.body);
    },
  );

  typed.post(
    "/v1/admin/notify/dapps/:dappId/sender-class",
    {
      preHandler: requireAdmin,
      schema: {
        params: DappIdParamsSchema,
        body: AdminDappSenderClassRequestSchema,
        response: { 200: DappSchema, 401: ErrorBodySchema, 404: ErrorBodySchema, 409: ErrorBodySchema },
      },
    },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitNotifyQuota(opts.db, "notify:admin-write:" + actor.account, 60, MIN_MS);
      return setDappSenderClass(opts.db, opts.runtime, actor, request.params.dappId, request.body);
    },
  );
};
