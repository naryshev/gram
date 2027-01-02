import { z } from "zod";
import {
  AccountIdSchema,
  ConsensusTimestampSchema,
  ConversationIdSchema,
  SequenceSchema,
  TopicIdSchema,
  UnpaddedBase64UrlSchema,
} from "./primitives.js";

export const WsTicketQuerySchema = z
  .object({
    ticket: z.string().min(1),
  })
  .strict();

export const WsTicketResponseSchema = z
  .object({
    ticket: z.string().min(1),
    expires: z.string().min(1),
  })
  .strict();

export const WsSubscribeMessageSchema = z
  .object({
    sub: z.array(TopicIdSchema).min(1),
  })
  .strict();

export const WsMsgEventSchema = z
  .object({
    type: z.literal("msg"),
    topicId: TopicIdSchema,
    firstSeq: SequenceSchema,
    lastSeq: SequenceSchema,
    consensusTimestamp: ConsensusTimestampSchema,
    payload: UnpaddedBase64UrlSchema,
  })
  .strict();

export const WsDirEventSchema = z
  .object({
    type: z.literal("dir"),
    account: AccountIdSchema,
  })
  .strict();

export const WsReceiptEventSchema = z
  .object({
    type: z.literal("receipt"),
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    account: AccountIdSchema,
    deliveredSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** Null when read receipts are disabled by the sender or the recipient. */
    seenSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    opaqueMarker: z.string().nullable().optional(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const WsConversationDetachedEventSchema = z
  .object({
    type: z.literal("conversation_detached"),
    conversationId: ConversationIdSchema,
    /** Null for community Announcements subscribers who are not members of this group. */
    topicId: TopicIdSchema.nullable(),
    /** The community the conversation was detached from. */
    serverId: z.string().min(1).max(128),
  })
  .strict();

export const WsTypingClientMessageSchema = z.union([
  z
    .object({
      type: z.literal("typing"),
      topicId: TopicIdSchema,
      state: z.enum(["start", "stop"]),
    })
    .strict(),
  z
    .object({
      type: z.literal("typing"),
      conversationId: ConversationIdSchema,
      state: z.enum(["start", "stop"]),
    })
    .strict(),
]);

export const WsTypingEventSchema = z
  .object({
    type: z.literal("typing"),
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    account: AccountIdSchema,
    state: z.enum(["start", "stop"]),
  })
  .strict();

/**
 * Sent only to the sockets of the account whose chat-list state or settings changed.
 * Carries no content; clients re-read GET /v1/me/chat-state.
 */
export const WsChatStateEventSchema = z
  .object({
    type: z.literal("chat_state"),
    scope: z.enum(["threads", "settings", "pending"]),
  })
  .strict();

export const WsNotifyEventSchema = z
  .object({
    type: z.literal("notify"),
    box: z.enum(["inbox", "requests"]),
    dappId: z.string().regex(/^dapp_[0-9a-f]{32}$/),
    notificationId: z.string().regex(/^ntf_[0-9a-f]{32}$/),
  })
  .strict();

export const WsServerEventSchema = z.discriminatedUnion("type", [
  WsMsgEventSchema,
  WsDirEventSchema,
  WsReceiptEventSchema,
  WsConversationDetachedEventSchema,
  WsTypingEventSchema,
  WsChatStateEventSchema,
  WsNotifyEventSchema,
]);

export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;
export type WsSubscribeMessage = z.infer<typeof WsSubscribeMessageSchema>;
export type WsMsgEvent = z.infer<typeof WsMsgEventSchema>;
export type WsDirEvent = z.infer<typeof WsDirEventSchema>;
export type WsReceiptEvent = z.infer<typeof WsReceiptEventSchema>;
export type WsConversationDetachedEvent = z.infer<typeof WsConversationDetachedEventSchema>;
export type WsChatStateEvent = z.infer<typeof WsChatStateEventSchema>;
export type WsNotifyEvent = z.infer<typeof WsNotifyEventSchema>;
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;
export type WsTypingClientMessage = z.infer<typeof WsTypingClientMessageSchema>;
export type WsTypingEvent = z.infer<typeof WsTypingEventSchema>;
