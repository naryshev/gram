import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  InviteCodeParamsSchema,
  InviteGetResponseSchema,
  InvitesCreateRequestSchema,
  InvitesRedeemResponseSchema,
  ServerIdParamsSchema,
  ServerMemberParamsSchema,
  ServerSchema,
  ServersCreateRequestSchema,
  ServersInviteResponseSchema,
  ServersPendingResponseSchema,
  ServersRoleRequestSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { createAuthGuards } from "../auth/middleware.js";
import {
  createInvite,
  createServer,
  getInvite,
  getServer,
  joinInvite,
  pendingMembers,
  setMemberRole,
} from "../invites/service.js";
import { rateLimiter } from "../rate-limit.js";

export const inviteRoutes: FastifyPluginAsync<{ db: Database; jwtSecret: string }> = async (
  app,
  opts,
) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/servers",
    {
      preHandler: guards.requireAccess,
      schema: { body: ServersCreateRequestSchema, response: { 200: ServerSchema } },
    },
    async (request) => {
      rateLimiter.hit(`server-create:${request.device!.account}`, 10, 60_000);
      return createServer(opts.db, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/servers/:id",
    { preHandler: guards.requireAccess, schema: { params: ServerIdParamsSchema } },
    async (request) => {
      rateLimiter.hit(`server-get:${request.device!.account}`, 60, 60_000);
      return getServer(opts.db, request.params.id, request.device!.account);
    },
  );

  typed.post(
    "/v1/servers/:id/invites",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema, response: { 200: ServersInviteResponseSchema } },
    },
    async (request) => {
      rateLimiter.hit(`invite-create:${request.device!.account}`, 20, 60_000);
      return createInvite(opts.db, request.device!.account, { serverId: request.params.id });
    },
  );

  typed.post(
    "/v1/invites",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: InvitesCreateRequestSchema,
        response: { 200: ServersInviteResponseSchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`invite-create:${request.device!.account}`, 20, 60_000);
      return createInvite(opts.db, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/invites/:code",
    { schema: { params: InviteCodeParamsSchema, response: { 200: InviteGetResponseSchema } } },
    async (request) => {
      rateLimiter.hit(`invite-get:${request.ip}`, 30, 60_000);
      return getInvite(opts.db, request.params.code);
    },
  );

  typed.post(
    "/v1/invites/:code/join",
    {
      preHandler: guards.requireAccess,
      schema: { params: InviteCodeParamsSchema, response: { 200: InvitesRedeemResponseSchema } },
    },
    async (request) => {
      rateLimiter.hit(`invite-join:${request.device!.account}`, 20, 60_000);
      return joinInvite(opts.db, request.device!.account, request.params.code);
    },
  );

  typed.post(
    "/v1/invites/:code/redeem",
    { preHandler: guards.requireAccess, schema: { params: InviteCodeParamsSchema } },
    async (request) => {
      rateLimiter.hit(`invite-join:${request.device!.account}`, 20, 60_000);
      return joinInvite(opts.db, request.device!.account, request.params.code);
    },
  );

  typed.get(
    "/v1/servers/:id/pending",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema, response: { 200: ServersPendingResponseSchema } },
    },
    async (request) => pendingMembers(opts.db, request.params.id, request.device!.account),
  );

  typed.put(
    "/v1/servers/:id/members/:account/role",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerMemberParamsSchema, body: ServersRoleRequestSchema },
    },
    async (request) => {
      await setMemberRole(
        opts.db,
        request.params.id,
        request.device!.account,
        request.params.account,
        request.body.role,
      );
    },
  );
};
