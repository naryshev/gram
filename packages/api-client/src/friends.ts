import { z } from "zod";
import { AccountIdSchema, ConversationIdSchema } from "./primitives.js";

/** Maximum length (characters) of a friend-request intro message. */
export const FRIEND_REQUEST_INTRO_MAX = 500;

export const FriendRequestStatusSchema = z.enum(["pending", "accepted", "declined"]);

export const FriendRequestSchema = z
  .object({
    id: z.string().min(1),
    fromAccount: AccountIdSchema,
    toAccount: AccountIdSchema,
    introMessage: z.string().max(FRIEND_REQUEST_INTRO_MAX).nullable(),
    status: FriendRequestStatusSchema,
    conversationId: ConversationIdSchema.nullable(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();

export const FriendRequestsCreateRequestSchema = z
  .object({
    toAccount: AccountIdSchema,
    // Length is validated after trimming/NUL stripping on the server.
    introMessage: z.string().max(4000).nullable().optional(),
  })
  .strict();

export const FriendRequestsCreateResponseSchema = z
  .object({
    request: FriendRequestSchema,
    conversationId: ConversationIdSchema.nullable(),
  })
  .strict();

export const FriendRequestsListResponseSchema = z
  .object({
    incoming: z.array(FriendRequestSchema),
    outgoing: z.array(FriendRequestSchema),
    friends: z.array(FriendRequestSchema),
  })
  .strict();

export const FriendRequestIdParamsSchema = z
  .object({
    id: z.string().min(1).max(128),
  })
  .strict();

export const FriendRequestsAcceptResponseSchema = z
  .object({
    request: FriendRequestSchema,
    conversationId: ConversationIdSchema,
  })
  .strict();

export const FriendRequestsDeclineResponseSchema = z
  .object({
    request: FriendRequestSchema,
  })
  .strict();

export const FriendsRemoveParamsSchema = z
  .object({
    account: AccountIdSchema,
  })
  .strict();

export const FriendsRemoveResponseSchema = z
  .object({
    removed: z.literal(true),
  })
  .strict();

export type FriendRequestStatus = z.infer<typeof FriendRequestStatusSchema>;
export type FriendRequest = z.infer<typeof FriendRequestSchema>;
export type FriendRequestsCreateRequest = z.infer<typeof FriendRequestsCreateRequestSchema>;
export type FriendRequestsCreateResponse = z.infer<typeof FriendRequestsCreateResponseSchema>;
export type FriendRequestsListResponse = z.infer<typeof FriendRequestsListResponseSchema>;
export type FriendRequestsAcceptResponse = z.infer<typeof FriendRequestsAcceptResponseSchema>;
export type FriendRequestsDeclineResponse = z.infer<typeof FriendRequestsDeclineResponseSchema>;
export type FriendsRemoveResponse = z.infer<typeof FriendsRemoveResponseSchema>;
