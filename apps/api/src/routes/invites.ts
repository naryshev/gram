import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  InviteCodeParamsSchema,
  InviteGetResponseSchema,
  InvitesCreateRequestSchema,
  InvitesRedeemResponseSchema,
  ServerGroupCreateRequestSchema,
  ServerGroupCreateResponseSchema,
  ServerGroupJoinResponseSchema,
  ServerGroupParamsSchema,
  ServerIdParamsSchema,
  ServerInvitesListResponseSchema,
  ServerInviteCreateRequestSchema,
  ServerInviteParamsSchema,
  ServerMemberParamsSchema,
  ServerSchema,
  ServersCreateRequestSchema,
  ServersInviteResponseSchema,
  ServersListResponseSchema,
  ServersPendingResponseSchema,
  ServersRoleRequestSchema,
  ServersUpdateRequestSchema,
} from "@gram/api-client";
import { HttpError } from "../errors.js";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import {
  attachGroupToServer,
  createInvite,
  revokeServerInvite,
  createServer,
  createServerGroup,
  deleteServer,
  detachGroupFromServer,
  getInvite,
  getServer,
  getServerAvatar,
  joinInvite,
  joinServerGroup,
  leaveServer,
  listServerInvites,
  listServers,
  pendingMembers,
  removeServerMember,
  setMemberRole,
  updateServer,
} from "../invites/service.js";
import { conversationAvatarEtag } from "../conversations/avatar.js";
import { ifNoneMatchSatisfied } from "../conversations/get-avatar.js";
import { rateLimiter } from "../rate-limit.js";

const AVATAR_BODY_LIMIT = 64 * 1024;

export const inviteRoutes: FastifyPluginAsync<{
  db: Database;
  runtime: ApiRuntime;
  jwtSecret: string;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.get(
    "/v1/servers",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: ServersListResponseSchema } },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-list:${request.device!.account}`, 60, 60_000);
      reply.header("Cache-Control", "private, no-store");
      reply.header("Vary", "Origin, Authorization");
      return listServers(opts.db, request.device!.account);
    },
  );

  typed.post(
    "/v1/servers",
    {
      bodyLimit: AVATAR_BODY_LIMIT,
      preHandler: guards.requireAccess,
      schema: { body: ServersCreateRequestSchema, response: { 200: ServerSchema } },
    },
    async (request) => {
      rateLimiter.hit(`server-create:${request.device!.account}`, 10, 60_000);
      return createServer(opts.db, opts.runtime, request.device!.account, request.body);
    },
  );

  typed.get(
    "/v1/servers/:id",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema, response: { 200: ServerSchema } },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-get:${request.device!.account}`, 60, 60_000);
      reply.header("Cache-Control", "private, no-store");
      reply.header("Vary", "Origin, Authorization");
      return getServer(opts.db, request.params.id, request.device!.account);
    },
  );

  typed.patch(
    "/v1/servers/:id",
    {
      bodyLimit: AVATAR_BODY_LIMIT,
      preHandler: guards.requireAccess,
      schema: {
        params: ServerIdParamsSchema,
        body: ServersUpdateRequestSchema,
        response: { 200: ServerSchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`server-update:${request.device!.account}`, 30, 60_000);
      return updateServer(opts.db, request.params.id, request.device!.account, request.body);
    },
  );

  typed.delete(
    "/v1/servers/:id",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-delete:${request.device!.account}`, 10, 60_000);
      await deleteServer(opts.db, request.params.id, request.device!.account, opts.runtime.hub);
      return reply.status(204).send();
    },
  );

  typed.post(
    "/v1/servers/:id/leave",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-leave:${request.device!.account}`, 20, 60_000);
      await leaveServer(opts.db, request.params.id, request.device!.account, opts.runtime.hub);
      return reply.status(204).send();
    },
  );

  typed.delete(
    "/v1/servers/:id/members/:account",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerMemberParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-member-remove:${request.device!.account}`, 30, 60_000);
      await removeServerMember(
        opts.db,
        request.params.id,
        request.device!.account,
        request.params.account,
        opts.runtime.hub,
      );
      return reply.status(204).send();
    },
  );

  typed.get(
    "/v1/servers/:id/avatar",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-avatar:${request.device!.account}`, 300, 60_000);
      // Authorize before checking If-None-Match so non-members always get 403.
      const result = await getServerAvatar(opts.db, request.params.id, request.device!.account);
      const etag = conversationAvatarEtag(result.avatarHash);
      reply.header("Cache-Control", "private, no-store");
      reply.header("Vary", "Origin, Authorization");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Security-Policy", "default-src 'none'");
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        return reply.status(304).send();
      }
      return result;
    },
  );

  typed.post(
    "/v1/servers/:id/groups",
    {
      bodyLimit: AVATAR_BODY_LIMIT,
      preHandler: guards.requireAccess,
      schema: {
        params: ServerIdParamsSchema,
        body: ServerGroupCreateRequestSchema,
        response: { 200: ServerGroupCreateResponseSchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`server-group-create:${request.device!.account}`, 20, 60_000);
      return createServerGroup(
        opts.db,
        opts.runtime,
        request.params.id,
        request.device!.account,
        request.body,
      );
    },
  );

  typed.post(
    "/v1/servers/:id/groups/:conversationId",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerGroupParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-group-attach:${request.device!.account}`, 30, 60_000);
      await attachGroupToServer(
        opts.db,
        request.params.id,
        request.params.conversationId,
        request.device!.account,
      );
      return reply.status(204).send();
    },
  );

  typed.delete(
    "/v1/servers/:id/groups/:conversationId",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerGroupParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-group-detach:${request.device!.account}`, 30, 60_000);
      await detachGroupFromServer(
        opts.db,
        request.params.id,
        request.params.conversationId,
        request.device!.account,
      );
      return reply.status(204).send();
    },
  );

  typed.post(
    "/v1/servers/:id/groups/:conversationId/join",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ServerGroupParamsSchema,
        response: { 200: ServerGroupJoinResponseSchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`server-group-join:${request.device!.account}`, 30, 60_000);
      return joinServerGroup(
        opts.db,
        request.params.id,
        request.params.conversationId,
        request.device!.account,
      );
    },
  );

  typed.get(
    "/v1/servers/:id/invites",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ServerIdParamsSchema,
        response: { 200: ServerInvitesListResponseSchema },
      },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-invites-list:${request.device!.account}`, 60, 60_000);
      reply.header("Cache-Control", "private, no-store");
      reply.header("Vary", "Origin, Authorization");
      return listServerInvites(opts.db, request.params.id, request.device!.account);
    },
  );

  typed.post(
    "/v1/servers/:id/invites",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ServerIdParamsSchema,
        response: { 200: ServersInviteResponseSchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`invite-create:${request.device!.account}`, 20, 60_000);
      // Body is optional (clients may POST with no body); validate it when present.
      const raw = request.body ?? {};
      const parsed = ServerInviteCreateRequestSchema.safeParse(raw);
      if (!parsed.success) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid community invite options");
      }
      const body = parsed.data;
      return createInvite(
        opts.db,
        request.device!.account,
        { ...body, serverId: request.params.id },
        { communityEndpoint: true },
      );
    },
  );

  typed.delete(
    "/v1/servers/:id/invites/:code",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerInviteParamsSchema },
    },
    async (request, reply) => {
      rateLimiter.hit(`server-invite-revoke:${request.device!.account}`, 30, 60_000);
      await revokeServerInvite(
        opts.db,
        request.params.id,
        request.params.code,
        request.device!.account,
      );
      return reply.status(204).send();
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
    async (request, reply) => {
      await setMemberRole(
        opts.db,
        request.params.id,
        request.device!.account,
        request.params.account,
        request.body.role,
      );
      return reply.status(204).send();
    },
  );
};
