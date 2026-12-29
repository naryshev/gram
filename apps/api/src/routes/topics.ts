import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ConversationIdParamsSchema,
  ConversationUpdateRequestSchema,
  ConversationUpdateResponseSchema,
  ConversationsAclRequestSchema,
  DmsCreateRequestSchema,
  DmsCreateResponseSchema,
  ErrorBodySchema,
  GroupsCreateRequestSchema,
  GroupsCreateResponseSchema,
  AccountIdSchema,
  ConversationsListResponseSchema,
  TopicIdParamsSchema,
  TopicsMessagesGetQuerySchema,
  TopicsMessagesGetResponseSchema,
  TopicsMessagesPostRequestSchema,
  TopicsMessagesPostResponseSchema,
} from "@gram/api-client";
import { z } from "zod";
import type { ApiConfig } from "../config.js";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import { ErrorCode } from "@gram/api-client";
import { HttpError } from "../errors.js";
import {
  IDEMPOTENCY_KEY_PATTERN,
  createDm,
  createGroup,
  createSponsoredTopic,
  getTopicMessages,
  submitTopicMessage,
  updateAcl,
  updateConversationName,
} from "../relay/service.js";
import { listConversations } from "../conversations/list.js";

const TopicsCreateRequestSchema = z
  .object({
    kind: z.enum(["inbox", "conversation", "dm", "group", "channel"]).default("conversation"),
    peer: AccountIdSchema.optional(),
    members: z.array(AccountIdSchema).max(500).optional(),
  })
  .strict();

export const topicRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post("/v1/topics", { preHandler: guards.requireAccess }, async (request) => {
    rateLimiter.hit(`topic-create:${request.device!.account}`, 10, 60_000);
    const body = TopicsCreateRequestSchema.parse(request.body ?? {});
    return createSponsoredTopic(opts.db, opts.runtime, request.device!.account, body);
  });

  typed.post(
    "/v1/dms",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: DmsCreateRequestSchema,
        response: { 200: DmsCreateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`topic-create:${request.device!.account}`, 10, 60_000);
      return createDm(opts.db, opts.runtime, request.device!.account, request.body.peer);
    },
  );

  typed.post(
    "/v1/groups",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: GroupsCreateRequestSchema,
        response: { 200: GroupsCreateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`topic-create:${request.device!.account}`, 10, 60_000);
      return createGroup(
        opts.db,
        opts.runtime,
        request.device!.account,
        request.body.members ?? [],
        request.body.serverId,
        request.body.channelId,
        request.body.name,
      );
    },
  );

  typed.get(
    "/v1/conversations",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: ConversationsListResponseSchema } },
    },
    async (request) => {
      const caller = request.device!.account;
      rateLimiter.hit("conversations-list:" + caller, 120, 60_000);
      return listConversations(opts.db, caller);
    },
  );

  typed.patch(
    "/v1/conversations/:id",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationIdParamsSchema,
        body: ConversationUpdateRequestSchema,
        response: { 200: ConversationUpdateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("conversation-update:" + request.device!.account, 30, 60_000);
      return updateConversationName(
        opts.db,
        request.params.id,
        request.device!.account,
        request.body.name,
      );
    },
  );

  typed.put(
    "/v1/conversations/:id/acl",
    {
      preHandler: guards.requireAccess,
      schema: { params: ConversationIdParamsSchema, body: ConversationsAclRequestSchema },
    },
    async (request) => {
      await updateAcl(
        opts.db,
        opts.runtime,
        request.params.id,
        request.device!.account,
        request.body.add,
        request.body.remove,
      );
      return { conversationId: request.params.id };
    },
  );

  typed.post(
    "/v1/topics/:topicId/messages",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: TopicIdParamsSchema,
        body: TopicsMessagesPostRequestSchema,
        response: { 200: TopicsMessagesPostResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      const header = request.headers["idempotency-key"];
      if (Array.isArray(header)) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid Idempotency-Key header");
      }
      const key = typeof header === "string" ? header : undefined;
      if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid Idempotency-Key header");
      }
      return submitTopicMessage(
        opts.db,
        opts.runtime,
        opts.config,
        request.device!,
        request.params.topicId,
        request.body.envelope,
        key,
      );
    },
  );

  typed.get(
    "/v1/topics/:topicId/messages",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: TopicIdParamsSchema,
        querystring: TopicsMessagesGetQuerySchema,
        response: { 200: TopicsMessagesGetResponseSchema },
      },
    },
    async (request) =>
      getTopicMessages(
        opts.db,
        opts.runtime,
        request.params.topicId,
        request.device!.account,
        request.query.after ?? 0,
        request.query.limit ?? 100,
      ),
  );
};
