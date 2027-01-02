import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  AdminAppActionRequestSchema,
  AdminAppApproveRequestSchema,
  AdminAppChallengeRequestSchema,
  AdminAppAuditListResponseSchema,
  AdminAppsListQuerySchema,
  AdminAppsListResponseSchema,
  AppAuditListResponseSchema,
  AppChallengeResponseSchema,
  AppIdParamsSchema,
  AppKeyIssueRequestSchema,
  AppKeyIssuedSchema,
  AppKeyParamsSchema,
  AppKeysListResponseSchema,
  AppManageChallengeRequestSchema,
  AppPaginationQuerySchema,
  AppPatchRequestSchema,
  AppRegisterRequestSchema,
  AppRegistryChallengeRequestSchema,
  AppRegistryChallengeResponseSchema,
  AppRevokeAllRequestSchema,
  AppRevokeAllResponseSchema,
  AppSchema,
  OwnerAppsResponseSchema,
} from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import { createAuthGuards } from "../auth/middleware.js";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { hashClientIp, type DomainProofFetch } from "./crypto.js";
import { secureDomainProofFetch } from "./domain-fetch.js";
import { hitAppQuota } from "./quotas.js";
import {
  approveApp,
  createAdminChallenge,
  createRegistryChallenge,
  getPublicApp,
  isMessagingAdmin,
  listAdminApps,
  listAdminAudit,
  listOwnerApps,
  notFoundError,
  registerApp,
  rejectApp,
  suspendApp,
} from "./registry-service.js";
import {
  authenticateAppKey,
  createManageChallenge,
  createRevokeAllChallenge,
  deleteAppKey,
  issueAppKey,
  listAppKeys,
  listOwnerAudit,
  patchApp,
  revokeAllAppKeys,
  revokeCurrentKey,
  rotateCurrentKey,
} from "./keys-service.js";

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

export interface AppRoutesOptions {
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
  domainProofFetch?: DomainProofFetch;
}

export const appRegistryRoutes: FastifyPluginAsync<AppRoutesOptions> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);
  const fetchImpl = opts.domainProofFetch ?? secureDomainProofFetch;
  const ipSecret = opts.config.rateLimitIpSecret;

  const ipBucket = (route: string, request: FastifyRequest) => `msg:${route}:${hashClientIp(ipSecret, request.ip)}`;

  async function requireUser(request: FastifyRequest, reply: FastifyReply): Promise<Actor> {
    await guards.requireAccess(request, reply);
    const device = request.device;
    if (!device) throw notFoundError();
    return { account: device.account, deviceId: device.deviceId };
  }

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      await guards.requireAccess(request, reply);
    } catch {
      throw notFoundError();
    }
    const account = request.device?.account;
    if (!account || !isMessagingAdmin(opts.config, account)) throw notFoundError();
  }

  typed.post(
    "/v1/apps/registry/challenge",
    { schema: { body: AppRegistryChallengeRequestSchema, response: { 200: AppRegistryChallengeResponseSchema } } },
    async (request) => {
      await hitAppQuota(opts.db, ipBucket("pub-challenge", request), 10, HOUR_MS);
      return createRegistryChallenge(opts.db, opts.config, request.body);
    },
  );

  typed.post(
    "/v1/apps",
    { schema: { body: AppRegisterRequestSchema, response: { 201: AppSchema } } },
    async (request, reply) => {
      await hitAppQuota(opts.db, ipBucket("pub-register", request), 10, HOUR_MS);
      const created = await registerApp(opts.db, opts.runtime, opts.config, request.body);
      return reply.status(201).send(created);
    },
  );

  typed.get("/v1/apps/mine", { schema: { response: { 200: OwnerAppsResponseSchema } } }, async (request, reply) => {
    const actor = await requireUser(request, reply);
    return listOwnerApps(opts.db, actor.account);
  });

  app.get<{ Params: { appId: string } }>("/v1/apps/:appId", async (request) => {
    await hitAppQuota(opts.db, ipBucket("pub-read", request), 120, MIN_MS);
    return getPublicApp(opts.db, request.params.appId);
  });

  typed.post(
    "/v1/apps/:appId/manage/challenge",
    {
      schema: { params: AppIdParamsSchema, body: AppManageChallengeRequestSchema, response: { 200: AppChallengeResponseSchema } },
    },
    async (request, reply) => {
      const actor = await requireUser(request, reply);
      await hitAppQuota(opts.db, `msg:owner-write:${actor.account}`, 30, MIN_MS);
      return createManageChallenge(opts.db, opts.config, actor, request.params.appId, request.body);
    },
  );

  typed.patch(
    "/v1/apps/:appId",
    { schema: { params: AppIdParamsSchema, body: AppPatchRequestSchema, response: { 200: AppSchema } } },
    async (request, reply) => {
      const actor = await requireUser(request, reply);
      await hitAppQuota(opts.db, `msg:owner-write:${actor.account}`, 30, MIN_MS);
      return patchApp(opts.db, opts.runtime, opts.config, actor, request.params.appId, request.body);
    },
  );

  typed.get(
    "/v1/apps/:appId/keys",
    { schema: { params: AppIdParamsSchema, response: { 200: AppKeysListResponseSchema } } },
    async (request, reply) => listAppKeys(opts.db, await requireUser(request, reply), request.params.appId),
  );

  typed.post(
    "/v1/apps/:appId/keys",
    { schema: { params: AppIdParamsSchema, body: AppKeyIssueRequestSchema, response: { 201: AppKeyIssuedSchema } } },
    async (request, reply) => {
      const actor = await requireUser(request, reply);
      await hitAppQuota(opts.db, `msg:owner-write:${actor.account}`, 30, MIN_MS);
      const issued = await issueAppKey(opts.db, opts.runtime, opts.config, actor, request.params.appId, request.body);
      return reply.status(201).send(issued);
    },
  );

  typed.post(
    "/v1/apps/:appId/keys/current/rotate",
    { schema: { params: AppIdParamsSchema, response: { 201: AppKeyIssuedSchema } } },
    async (request, reply) => {
      const key = await authenticateAppKey(opts.db, request.headers.authorization);
      if (key.appId !== request.params.appId) throw notFoundError();
      return reply.status(201).send(await rotateCurrentKey(opts.db, key));
    },
  );

  typed.delete(
    "/v1/apps/:appId/keys/current",
    { schema: { params: AppIdParamsSchema } },
    async (request, reply) => {
      const key = await authenticateAppKey(opts.db, request.headers.authorization);
      if (key.appId !== request.params.appId) throw notFoundError();
      await revokeCurrentKey(opts.db, key);
      return reply.status(204).send();
    },
  );

  typed.post(
    "/v1/apps/:appId/keys/revoke-all/challenge",
    { schema: { params: AppIdParamsSchema, response: { 200: AppChallengeResponseSchema } } },
    async (request) => {
      await hitAppQuota(opts.db, ipBucket("pub-revoke-all", request), 10, HOUR_MS);
      return createRevokeAllChallenge(opts.db, opts.config, request.params.appId);
    },
  );

  typed.post(
    "/v1/apps/:appId/keys/revoke-all",
    { schema: { params: AppIdParamsSchema, body: AppRevokeAllRequestSchema, response: { 200: AppRevokeAllResponseSchema } } },
    async (request) => {
      await hitAppQuota(opts.db, ipBucket("pub-revoke-all", request), 10, HOUR_MS);
      return revokeAllAppKeys(opts.db, opts.runtime, opts.config, request.params.appId, request.body);
    },
  );

  typed.delete(
    "/v1/apps/:appId/keys/:keyId",
    { schema: { params: AppKeyParamsSchema } },
    async (request, reply) => {
      const actor = await requireUser(request, reply);
      await deleteAppKey(opts.db, actor, request.params.appId, request.params.keyId);
      return reply.status(204).send();
    },
  );

  typed.get(
    "/v1/apps/:appId/audit",
    { schema: { params: AppIdParamsSchema, querystring: AppPaginationQuerySchema, response: { 200: AppAuditListResponseSchema } } },
    async (request, reply) =>
      listOwnerAudit(opts.db, await requireUser(request, reply), request.params.appId, request.query),
  );

  typed.get(
    "/v1/admin/apps",
    { preHandler: requireAdmin, schema: { querystring: AdminAppsListQuerySchema, response: { 200: AdminAppsListResponseSchema } } },
    async (request) => listAdminApps(opts.db, request.query),
  );

  typed.get(
    "/v1/admin/apps/audit",
    { preHandler: requireAdmin, schema: { querystring: AppPaginationQuerySchema, response: { 200: AdminAppAuditListResponseSchema } } },
    async (request) => listAdminAudit(opts.db, request.query),
  );

  typed.post(
    "/v1/admin/apps/challenge",
    { preHandler: requireAdmin, schema: { body: AdminAppChallengeRequestSchema, response: { 200: AppChallengeResponseSchema } } },
    async (request) => {
      const account = request.device!.account;
      await hitAppQuota(opts.db, `msg:admin-write:${account}`, 60, MIN_MS);
      return createAdminChallenge(opts.db, opts.config, account, request.body);
    },
  );

  typed.post(
    "/v1/admin/apps/:appId/approve",
    { preHandler: requireAdmin, schema: { params: AppIdParamsSchema, body: AdminAppApproveRequestSchema, response: { 200: AppSchema } } },
    async (request) => {
      const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
      await hitAppQuota(opts.db, `msg:admin-write:${actor.account}`, 60, MIN_MS);
      return approveApp(opts.db, opts.runtime, opts.config, actor, request.params.appId, request.body, fetchImpl);
    },
  );

  for (const action of ["reject", "suspend"] as const) {
    typed.post(
      `/v1/admin/apps/:appId/${action}`,
      { preHandler: requireAdmin, schema: { params: AppIdParamsSchema, body: AdminAppActionRequestSchema, response: { 200: AppSchema } } },
      async (request) => {
        const actor = { account: request.device!.account, deviceId: request.device!.deviceId };
        await hitAppQuota(opts.db, `msg:admin-write:${actor.account}`, 60, MIN_MS);
        const { appId } = request.params;
        if (action === "reject") return rejectApp(opts.db, opts.runtime, opts.config, actor, appId, request.body);
        return suspendApp(opts.db, opts.runtime, opts.config, actor, appId, request.body);
      },
    );
  }
};

type Actor = { account: string; deviceId: string };
