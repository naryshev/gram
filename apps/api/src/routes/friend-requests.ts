import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  FriendRequestIdParamsSchema,
  FriendRequestsAcceptResponseSchema,
  FriendRequestsCreateRequestSchema,
  FriendRequestsCreateResponseSchema,
  FriendRequestsDeclineResponseSchema,
  FriendRequestsListResponseSchema,
  FriendsRemoveParamsSchema,
  FriendsRemoveResponseSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import {
  FRIEND_REQUESTS_PER_HOUR,
  acceptFriendRequest,
  createFriendRequest,
  declineFriendRequest,
  listFriendRequests,
  removeFriend,
} from "../friends/service.js";

const HOUR_MS = 60 * 60 * 1000;

export const friendRequestRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/friend-requests",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: FriendRequestsCreateRequestSchema,
        response: {
          200: FriendRequestsCreateResponseSchema,
          201: FriendRequestsCreateResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const caller = request.device!.account;
      rateLimiter.hit(`friend-request-create:${caller}`, FRIEND_REQUESTS_PER_HOUR, HOUR_MS);
      const result = await createFriendRequest(
        opts.db,
        opts.runtime,
        caller,
        request.body.toAccount,
        request.body.introMessage,
      );
      return reply
        .code(result.status)
        .send({ request: result.request, conversationId: result.conversationId });
    },
  );

  typed.get(
    "/v1/friend-requests",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: FriendRequestsListResponseSchema } },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`friend-request-list:${caller}`, 120, 60_000);
      return listFriendRequests(opts.db, caller);
    },
  );

  typed.post(
    "/v1/friend-requests/:id/accept",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: FriendRequestIdParamsSchema,
        response: { 200: FriendRequestsAcceptResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`friend-request-resolve:${caller}`, 120, 60_000);
      return acceptFriendRequest(opts.db, opts.runtime, caller, request.params.id);
    },
  );

  typed.post(
    "/v1/friend-requests/:id/decline",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: FriendRequestIdParamsSchema,
        response: { 200: FriendRequestsDeclineResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`friend-request-resolve:${caller}`, 120, 60_000);
      return declineFriendRequest(opts.db, caller, request.params.id);
    },
  );

  typed.delete(
    "/v1/friends/:account",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: FriendsRemoveParamsSchema,
        response: { 200: FriendsRemoveResponseSchema },
      },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit(`friend-remove:${caller}`, 60, 60_000);
      return removeFriend(opts.db, caller, request.params.account);
    },
  );
};
