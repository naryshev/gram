import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ConversationIdParamsSchema,
  ConversationPendingAddRequestSchema,
  ConversationPendingAddResponseSchema,
  ConversationPendingCompleteRequestSchema,
  ConversationPendingCompleteResponseSchema,
  ConversationPendingParamsSchema,
  ConversationPendingRemoveResponseSchema,
  ConversationReceiptAckRequestSchema,
  ConversationReceiptAckResponseSchema,
  ConversationReceiptsListResponseSchema,
  ConversationUpdateRequestSchema,
  ConversationUpdateResponseSchema,
  ConversationsAclRequestSchema,
  DmsCreateRequestSchema,
  DmsCreateResponseSchema,
  ErrorBodySchema,
  GroupsCreateRequestSchema,
  GroupsCreateResponseSchema,
  AccountIdSchema,
  ConversationAvatarResponseSchema,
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
  updateConversation,
} from "../relay/service.js";
import { listConversations } from "../conversations/list.js";
import { conversationAvatarEtag } from "../conversations/avatar.js";
import { getConversationAvatar, ifNoneMatchSatisfied } from "../conversations/get-avatar.js";
import {
  addPendingMember,
  completePendingMember,
  removePendingMember,
} from "../conversations/pending.js";
import {
  ackConversationReceipt,
  getConversationReceipts,
} from "../conversations/receipts.js";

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

  typed.get(
    "/v1/conversations/:id/avatar",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationIdParamsSchema,
        response: { 200: ConversationAvatarResponseSchema, 304: z.null() },
      },
    },
    async (request, reply) => {
      const caller = request.device!.account;
      rateLimiter.hit("conversation-avatar:" + caller, 300, 60_000);
      // Authorization runs first, so a conditional request never bypasses the ACL.
      const result = await getConversationAvatar(opts.db, request.params.id, caller);
      const etag = conversationAvatarEtag(result.avatarHash);
      reply.header("ETag", etag);
      if (ifNoneMatchSatisfied(request.headers["if-none-match"], etag)) {
        return reply.code(304).send(null);
      }
      return result;
    },
  );

  typed.patch(
    "/v1/conversations/:id",
    {
      preHandler: guards.requireAccess,
      // Tightly bounded to hold { name, avatar } where avatar <= 40 KiB decoded (~54.6 KB base64).
      bodyLimit: 64 * 1024,
      schema: {
        params: ConversationIdParamsSchema,
        body: ConversationUpdateRequestSchema,
        response: { 200: ConversationUpdateResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("conversation-update:" + request.device!.account, 30, 60_000);
      return updateConversation(
        opts.db,
        request.params.id,
        request.device!.account,
        request.body,
      );
    },
  );

  typed.post(
    "/v1/conversations/:id/pending",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationIdParamsSchema,
        body: ConversationPendingAddRequestSchema,
        response: { 200: ConversationPendingAddResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("conversation-pending:" + request.device!.account, 30, 60_000);
      return addPendingMember(
        opts.db,
        request.params.id,
        request.device!.account,
        request.body.account,
      );
    },
  );

  typed.delete(
    "/v1/conversations/:id/pending/:account",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationPendingParamsSchema,
        response: { 200: ConversationPendingRemoveResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("conversation-pending:" + request.device!.account, 30, 60_000);
      return removePendingMember(
        opts.db,
        request.params.id,
        request.device!.account,
        request.params.account,
      );
    },
  );

  typed.post(
    "/v1/conversations/:id/pending/complete",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationIdParamsSchema,
        body: ConversationPendingCompleteRequestSchema,
        response: { 200: ConversationPendingCompleteResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("conversation-pending:" + request.device!.account, 30, 60_000);
      return completePendingMember(
        opts.db,
        request.params.id,
        request.device!.account,
        request.body.account,
      );
    },
  );

  typed.get(
    "/v1/conversations/:id/receipts",
    {
      preHandler: guards.requireAccess,
      schema: {
        params: ConversationIdParamsSchema,
        response: { 200: ConversationReceiptsListResponseSchema, 404: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("receipt-get:" + request.device!.account, 120, 60_000);
      rateLimiter.hit(
        "receipt-get-device:" + request.device!.account + ":" + request.device!.deviceId,
        120,
        60_000,
      );
      return getConversationReceipts(opts.db, request.params.id, request.device!.account);
    },
  );

  typed.post(
    "/v1/conversations/:id/receipts",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 4 * 1024,
      schema: {
        params: ConversationIdParamsSchema,
        body: ConversationReceiptAckRequestSchema,
        response: {
          200: ConversationReceiptAckResponseSchema,
          400: ErrorBodySchema,
          404: ErrorBodySchema,
        },
      },
    },
    async (request) => {
      rateLimiter.hit("receipt-ack:" + request.device!.account, 120, 60_000);
      rateLimiter.hit("receipt-ack-device:" + request.device!.deviceId, 120, 60_000);
      return ackConversationReceipt(
        opts.db,
        opts.runtime,
        request.params.id,
        request.device!.account,
        request.body,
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
        request.log,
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
