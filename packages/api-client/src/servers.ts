import { z } from "zod";
import { AccountIdSchema, ConversationIdSchema, TopicIdSchema } from "./primitives.js";

export const ServerIdSchema = z.string().min(1).max(128);
export const ChannelIdSchema = z.string().min(1).max(128);
export const InviteCodeSchema = z.string().min(1).max(128);
export const ServerRoleSchema = z.enum(["owner", "admin", "member"]);

export const ServersCreateRequestSchema = z
  .object({
    name: z.string().min(1).max(80),
    icon: z.string().url().optional(),
  })
  .strict();

export const ServerSchema = z
  .object({
    id: ServerIdSchema,
    name: z.string().min(1).max(80),
    icon: z.string().url().optional(),
    owner: AccountIdSchema,
  })
  .strict();

export const ServerIdParamsSchema = z
  .object({
    id: ServerIdSchema,
  })
  .strict();

export const ServersChannelCreateRequestSchema = z
  .object({
    name: z.string().min(1).max(80),
    private: z.boolean().optional(),
  })
  .strict();

export const ServersChannelCreateResponseSchema = z
  .object({
    channelId: ChannelIdSchema,
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
  })
  .strict();

export const INVITE_DEFAULT_TTL_SECONDS = 72 * 60 * 60;
export const INVITE_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;

export const ServersInviteResponseSchema = z
  .object({
    code: InviteCodeSchema,
    expires: z.string().min(1),
    expiresAt: z.string().min(1).optional(),
  })
  .strict();

export const InviteCodeParamsSchema = z
  .object({
    code: InviteCodeSchema,
  })
  .strict();

export const InvitesCreateRequestSchema = z
  .object({
    serverId: ServerIdSchema.optional(),
    conversationId: z.string().min(1).max(128).optional(),
    expiresAt: z.string().min(1).optional(),
    ttlSeconds: z.number().int().min(1).max(INVITE_MAX_TTL_SECONDS).optional(),
    maxUses: z.number().int().min(1).optional(),
  })
  .strict();

export const InviteGetResponseSchema = z
  .object({
    code: InviteCodeSchema,
    serverId: ServerIdSchema.nullable(),
    conversationId: z.string().nullable(),
    expires: z.string().min(1),
    expiresAt: z.string().min(1).optional(),
    revoked: z.boolean(),
    expired: z.boolean(),
    uses: z.number().int().min(0),
    maxUses: z.number().int().nullable(),
  })
  .strict();

export const InvitesRedeemResponseSchema = z
  .object({
    serverId: ServerIdSchema.nullable(),
    conversationId: z.string().nullable().optional(),
    status: z.enum(["pending", "member"]),
  })
  .strict();

export const ServerMemberParamsSchema = z
  .object({
    id: ServerIdSchema,
    account: AccountIdSchema,
  })
  .strict();

export const ServersRoleRequestSchema = z
  .object({
    role: ServerRoleSchema,
  })
  .strict();

export const ServersPendingResponseSchema = z
  .object({
    accounts: z.array(AccountIdSchema),
  })
  .strict();

export type ServersCreateRequest = z.infer<typeof ServersCreateRequestSchema>;
export type Server = z.infer<typeof ServerSchema>;
export type ServersChannelCreateRequest = z.infer<typeof ServersChannelCreateRequestSchema>;
export type ServersInviteResponse = z.infer<typeof ServersInviteResponseSchema>;
export type InvitesCreateRequest = z.infer<typeof InvitesCreateRequestSchema>;
export type InviteGetResponse = z.infer<typeof InviteGetResponseSchema>;
export type InvitesRedeemResponse = z.infer<typeof InvitesRedeemResponseSchema>;
export type ServersRoleRequest = z.infer<typeof ServersRoleRequestSchema>;
export type ServersPendingResponse = z.infer<typeof ServersPendingResponseSchema>;
