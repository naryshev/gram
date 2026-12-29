import { z } from "zod";
import {
  AccountIdSchema,
  ConsensusTimestampSchema,
  ConversationIdSchema,
  SequenceSchema,
  TopicIdSchema,
  UnpaddedBase64UrlSchema,
  WalletSignatureSchema,
} from "./primitives.js";

export const DmsCreateRequestSchema = z
  .object({
    peer: AccountIdSchema,
  })
  .strict();

export const DmsCreateResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    created: z.boolean(),
  })
  .strict();

export const CONVERSATION_NAME_MAX = 100;

export const GroupsCreateRequestSchema = z
  .object({
    name: z.string().max(200).optional(),
    members: z.array(AccountIdSchema).max(500).optional().default([]),
    serverId: z.string().min(1).optional(),
    channelId: z.string().min(1).optional(),
  })
  .strict();

export const ConversationUpdateRequestSchema = z
  .object({
    name: z.string().max(200),
  })
  .strict();

export const ConversationUpdateResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    name: z.string().nullable(),
  })
  .strict();

export const GroupsCreateResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
  })
  .strict();

export const ConversationIdParamsSchema = z
  .object({
    id: ConversationIdSchema,
  })
  .strict();

export const ConversationsAclRequestSchema = z
  .object({
    add: z.array(AccountIdSchema),
    remove: z.array(AccountIdSchema),
    sig: WalletSignatureSchema,
  })
  .strict();

export const ConversationsAclResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
  })
  .strict();

export const TopicsCreateRequestSchema = z
  .object({
    kind: z.enum(["inbox", "conversation", "dm", "group", "channel"]).optional(),
    peer: AccountIdSchema.optional(),
    members: z.array(AccountIdSchema).max(500).optional(),
  })
  .strict();

export const TopicsCreateResponseSchema = z
  .object({
    topicId: TopicIdSchema,
    conversationId: ConversationIdSchema.optional(),
    created: z.boolean().optional(),
  })
  .strict();

export const TopicIdParamsSchema = z
  .object({
    topicId: TopicIdSchema,
  })
  .strict();

export const TopicsMessagesPostRequestSchema = z
  .object({
    envelope: UnpaddedBase64UrlSchema,
  })
  .strict();

export const TopicsMessagesPostResponseSchema = z
  .object({
    firstSeq: SequenceSchema,
    lastSeq: SequenceSchema,
    consensusTimestamp: ConsensusTimestampSchema,
    topicId: TopicIdSchema,
  })
  .strict();

export const TopicsMessagesGetQuerySchema = z
  .object({
    after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

export const TopicsMessageSchema = z
  .object({
    firstSeq: SequenceSchema,
    lastSeq: SequenceSchema,
    consensusTimestamp: ConsensusTimestampSchema,
    payload: UnpaddedBase64UrlSchema,
  })
  .strict();

export const TopicsMessagesGetResponseSchema = z
  .object({
    messages: z.array(TopicsMessageSchema),
  })
  .strict();

export type DmsCreateRequest = z.infer<typeof DmsCreateRequestSchema>;
export type DmsCreateResponse = z.infer<typeof DmsCreateResponseSchema>;
export type GroupsCreateRequest = z.input<typeof GroupsCreateRequestSchema>;
export type GroupsCreateResponse = z.infer<typeof GroupsCreateResponseSchema>;
export type ConversationUpdateRequest = z.infer<typeof ConversationUpdateRequestSchema>;
export type ConversationUpdateResponse = z.infer<typeof ConversationUpdateResponseSchema>;
export type ConversationsAclRequest = z.infer<typeof ConversationsAclRequestSchema>;
export type TopicsMessagesPostRequest = z.infer<typeof TopicsMessagesPostRequestSchema>;
export type TopicsCreateRequest = z.infer<typeof TopicsCreateRequestSchema>;
export type TopicsCreateResponse = z.infer<typeof TopicsCreateResponseSchema>;
export type TopicsMessagesPostResponse = z.infer<typeof TopicsMessagesPostResponseSchema>;
export type TopicsMessagesGetResponse = z.infer<typeof TopicsMessagesGetResponseSchema>;

export const ConversationKindSchema = z.enum(["dm", "group", "channel"]);
export const ConversationRoleSchema = z.enum(["owner", "admin", "member"]);

/** One conversation the authenticated caller belongs to (GET /v1/conversations). */
export const ConversationSummarySchema = z
  .object({
    id: ConversationIdSchema,
    kind: ConversationKindSchema,
    topicId: TopicIdSchema,
    name: z.string().nullable(),
    role: ConversationRoleSchema,
    members: z.array(AccountIdSchema),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    messageCount: z.number().int().min(0).optional(),
    lastMessageAt: z.iso.datetime().nullable().optional(),
  })
  .strict();

export const ConversationsListResponseSchema = z
  .object({
    conversations: z.array(ConversationSummarySchema),
  })
  .strict();

export type ConversationKind = z.infer<typeof ConversationKindSchema>;
export type ConversationRole = z.infer<typeof ConversationRoleSchema>;
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;
export type ConversationsListResponse = z.infer<typeof ConversationsListResponseSchema>;
