import { z } from "zod";
import {
  AccountIdSchema,
  ConsensusTimestampSchema,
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

export const WsServerEventSchema = z.discriminatedUnion("type", [
  WsMsgEventSchema,
  WsDirEventSchema,
]);

export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;
export type WsSubscribeMessage = z.infer<typeof WsSubscribeMessageSchema>;
export type WsMsgEvent = z.infer<typeof WsMsgEventSchema>;
export type WsDirEvent = z.infer<typeof WsDirEventSchema>;
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;
