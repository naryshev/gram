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
/** Maximum decoded group avatar size in bytes (40 KiB). */
export const CONVERSATION_AVATAR_MAX_BYTES = 40 * 1024;
/** Maximum data URL string length (23-char prefix + base64 of 40 KiB = 54,639, rounded to 55,000). */
export const CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH = 55_000;
/** Maximum pending member invites stored per conversation. */
export const MAX_PENDING_MEMBERS_PER_CONVERSATION = 50;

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
    name: z.string().max(200).optional(),
    avatar: z.string().max(CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH).nullable().optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.avatar !== undefined, {
    message: "must provide at least one of name or avatar",
  });

export const ConversationUpdateResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    name: z.string().nullable(),
    avatar: z.string().nullable().optional(),
    avatarHash: z.string().nullable().optional(),
  })
  .strict();

export const ConversationPendingMemberSchema = z
  .object({
    account: AccountIdSchema,
    invitedBy: AccountIdSchema,
    createdAt: z.iso.datetime(),
  })
  .strict();

export const ConversationPendingAddRequestSchema = z
  .object({
    account: AccountIdSchema,
  })
  .strict();

export const ConversationPendingAddResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    account: AccountIdSchema,
    invitedBy: AccountIdSchema,
    createdAt: z.iso.datetime(),
    created: z.boolean(),
  })
  .strict();

export const ConversationPendingParamsSchema = z
  .object({
    id: ConversationIdSchema,
    account: AccountIdSchema,
  })
  .strict();

export const ConversationPendingRemoveResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    account: AccountIdSchema,
    removed: z.boolean(),
  })
  .strict();

export const ConversationPendingCompleteRequestSchema = z
  .object({
    account: AccountIdSchema,
  })
  .strict();

export const ConversationPendingCompleteResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    account: AccountIdSchema,
    completed: z.boolean(),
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
    delivered: z.boolean().optional(),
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
export type ConversationPendingMember = z.infer<typeof ConversationPendingMemberSchema>;
export type ConversationPendingAddRequest = z.infer<typeof ConversationPendingAddRequestSchema>;
export type ConversationPendingAddResponse = z.infer<typeof ConversationPendingAddResponseSchema>;
export type ConversationPendingRemoveResponse = z.infer<typeof ConversationPendingRemoveResponseSchema>;
export type ConversationPendingCompleteRequest = z.infer<typeof ConversationPendingCompleteRequestSchema>;
export type ConversationPendingCompleteResponse = z.infer<typeof ConversationPendingCompleteResponseSchema>;
export type ConversationsAclRequest = z.infer<typeof ConversationsAclRequestSchema>;
export type TopicsMessagesPostRequest = z.infer<typeof TopicsMessagesPostRequestSchema>;
export type TopicsCreateRequest = z.infer<typeof TopicsCreateRequestSchema>;
export type TopicsCreateResponse = z.infer<typeof TopicsCreateResponseSchema>;
export type TopicsMessagesPostResponse = z.infer<typeof TopicsMessagesPostResponseSchema>;
export type TopicsMessagesGetResponse = z.infer<typeof TopicsMessagesGetResponseSchema>;

export const ConversationKindSchema = z.enum(["dm", "group", "channel"]);
export const ConversationRoleSchema = z.enum(["owner", "admin", "member"]);

/** GET /v1/conversations/:id/avatar (any current member). */
export const ConversationAvatarResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    avatar: z.string().nullable(),
    avatarHash: z.string().nullable(),
  })
  .strict();
export type ConversationAvatarResponse = z.infer<typeof ConversationAvatarResponseSchema>;

/** One conversation the authenticated caller belongs to (GET /v1/conversations). */
export const ConversationSummarySchema = z
  .object({
    id: ConversationIdSchema,
    kind: ConversationKindSchema,
    topicId: TopicIdSchema,
    name: z.string().nullable(),
    /** Legacy inline avatar. Current servers omit it and send avatarHash instead. */
    avatar: z.string().nullable().optional(),
    /** Short SHA-256 of the avatar data URL; null when the conversation has no avatar. */
    avatarHash: z.string().nullable().optional(),
    role: ConversationRoleSchema,
    members: z.array(AccountIdSchema),
    /** Pending invites, visible only to owners and admins. Plain members receive an empty list. */
    pendingMembers: z.array(ConversationPendingMemberSchema).optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    messageCount: z.number().int().min(0).optional(),
    lastMessageAt: z.iso.datetime().nullable().optional(),
    serverId: z.string().nullable().optional(),
    isAnnouncement: z.boolean().optional(),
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

/** Maximum length of an opaque/encrypted per-member read marker (unpadded base64url, <= 384 bytes decoded). */
export const RECEIPT_OPAQUE_MARKER_MAX_LENGTH = 512;

export const ConversationReceiptAckRequestSchema = z
  .object({
    deliveredSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    seenSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    opaqueMarker: UnpaddedBase64UrlSchema.max(RECEIPT_OPAQUE_MARKER_MAX_LENGTH)
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.deliveredSeq !== undefined ||
      value.seenSeq !== undefined ||
      value.opaqueMarker !== undefined,
    { message: "must provide at least one of deliveredSeq, seenSeq, or opaqueMarker" },
  );

export const ConversationReceiptSchema = z
  .object({
    account: AccountIdSchema,
    deliveredSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** Null when read receipts are disabled by this member or by the caller. */
    seenSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    opaqueMarker: z.string().nullable().optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const ConversationReceiptAckResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    receipt: ConversationReceiptSchema,
  })
  .strict();

export const ConversationReceiptsListResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    receipts: z.array(ConversationReceiptSchema),
  })
  .strict();

export type ConversationReceiptAckRequest = z.infer<typeof ConversationReceiptAckRequestSchema>;
export type ConversationReceipt = z.infer<typeof ConversationReceiptSchema>;
export type ConversationReceiptAckResponse = z.infer<typeof ConversationReceiptAckResponseSchema>;
export type ConversationReceiptsListResponse = z.infer<
  typeof ConversationReceiptsListResponseSchema
>;

export const ReadReceiptsSettingsSchema = z
  .object({
    readReceipts: z.boolean(),
  })
  .strict();
export type ReadReceiptsSettings = z.infer<typeof ReadReceiptsSettingsSchema>;

export const TypingIndicatorsSettingsSchema = z
  .object({ typingIndicators: z.boolean() })
  .strict();
export type TypingIndicatorsSettings = z.infer<typeof TypingIndicatorsSettingsSchema>;
