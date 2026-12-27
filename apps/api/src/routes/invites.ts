import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  InviteCodeParamsSchema,
  ServerIdParamsSchema,
  ServerMemberParamsSchema,
  ServerSchema,
  ServersCreateRequestSchema,
  ServersInviteResponseSchema,
  ServersPendingResponseSchema,
  ServersRoleRequestSchema,
} from "@gram/api-client";
import { z } from "zod";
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

const InvitesCreateRequestSchema = z
  .object({
    serverId: z.string().min(1).optional(),
    conversationId: z.string().min(1).optional(),
    expiresAt: z.string().min(1).optional(),
    maxUses: z.number().int().min(1).optional(),
  })
  .strict();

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
    async (request) => createServer(opts.db, request.device!.account, request.body),
  );

  typed.get(
    "/v1/servers/:id",
    { preHandler: guards.requireAccess, schema: { params: ServerIdParamsSchema } },
    async (request) => getServer(opts.db, request.params.id),
  );

  typed.post(
    "/v1/servers/:id/invites",
    {
      preHandler: guards.requireAccess,
      schema: { params: ServerIdParamsSchema, response: { 200: ServersInviteResponseSchema } },
    },
    async (request) => createInvite(opts.db, request.device!.account, { serverId: request.params.id }),
  );

  typed.post(
    "/v1/invites",
    { preHandler: guards.requireAccess },
    async (request) => {
      const body = InvitesCreateRequestSchema.parse(request.body);
      return createInvite(opts.db, request.device!.account, body);
    },
  );

  typed.get(
    "/v1/invites/:code",
    { schema: { params: InviteCodeParamsSchema } },
    async (request) => getInvite(opts.db, request.params.code),
  );

  typed.post(
    "/v1/invites/:code/join",
    { preHandler: guards.requireAccess, schema: { params: InviteCodeParamsSchema } },
    async (request) => joinInvite(opts.db, request.device!.account, request.params.code),
  );

  typed.post(
    "/v1/invites/:code/redeem",
    { preHandler: guards.requireAccess, schema: { params: InviteCodeParamsSchema } },
    async (request) => joinInvite(opts.db, request.device!.account, request.params.code),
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
