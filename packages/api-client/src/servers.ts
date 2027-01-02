import { z } from "zod";
import { AccountIdSchema, ConversationIdSchema, TopicIdSchema } from "./primitives.js";
import {
  CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH,
  CONVERSATION_NAME_MAX,
} from "./conversations.js";

export const ServerIdSchema = z.string().min(1).max(128);
export const ChannelIdSchema = z.string().min(1).max(128);
export const InviteCodeSchema = z.string().min(1).max(128);
export const ServerRoleSchema = z.enum(["owner", "admin", "member"]);

export const COMMUNITY_NAME_MAX = 100;
export const COMMUNITY_DESCRIPTION_MAX = 500;
export const COMMUNITY_ICON_MAX = 16;

export const ServersCreateRequestSchema = z
  .object({
    name: z.string().min(1).max(COMMUNITY_NAME_MAX),
    description: z.string().max(COMMUNITY_DESCRIPTION_MAX).optional(),
    icon: z.string().min(1).max(COMMUNITY_ICON_MAX).nullable().optional(),
    avatar: z.string().max(CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH).nullable().optional(),
  })
  .strict();

export const ServersUpdateRequestSchema = z
  .object({
    name: z.string().min(1).max(COMMUNITY_NAME_MAX).optional(),
    description: z.string().max(COMMUNITY_DESCRIPTION_MAX).optional(),
    icon: z.string().min(1).max(COMMUNITY_ICON_MAX).nullable().optional(),
    avatar: z.string().max(CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH).nullable().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.name !== undefined ||
      v.description !== undefined ||
      v.icon !== undefined ||
      v.avatar !== undefined,
    { message: "at least one field must be provided" },
  );

export const ServerGroupSummarySchema = z
  .object({
    id: ConversationIdSchema,
    topicId: TopicIdSchema.nullable(),
    name: z.string().nullable(),
    avatarHash: z.string().nullable(),
    isAnnouncement: z.boolean(),
    memberCount: z.number().int().min(0),
    isMember: z.boolean(),
    isPending: z.boolean(),
    role: ServerRoleSchema.nullable(),
  })
  .strict();

export const ServerSchema = z
  .object({
    id: ServerIdSchema,
    name: z.string().min(1).max(COMMUNITY_NAME_MAX),
    description: z.string().max(COMMUNITY_DESCRIPTION_MAX).optional(),
    icon: z.string().max(COMMUNITY_ICON_MAX).nullable().optional(),
    avatarHash: z.string().nullable().optional(),
    owner: AccountIdSchema,
    role: ServerRoleSchema.nullable().optional(),
    memberCount: z.number().int().min(0).optional(),
    announcementsConversationId: ConversationIdSchema.nullable().optional(),
    generalConversationId: ConversationIdSchema.nullable().optional(),
    createdAt: z.iso.datetime().optional(),
    groups: z.array(ServerGroupSummarySchema).optional(),
  })
  .strict();

export const ServersListResponseSchema = z
  .object({
    servers: z.array(ServerSchema),
  })
  .strict();

export const ServerAvatarResponseSchema = z
  .object({
    serverId: ServerIdSchema,
    avatar: z.string().nullable(),
    avatarHash: z.string().nullable(),
  })
  .strict();

export const ServerIdParamsSchema = z
  .object({
    id: ServerIdSchema,
  })
  .strict();

export const ServerGroupParamsSchema = z
  .object({
    id: ServerIdSchema,
    conversationId: ConversationIdSchema,
  })
  .strict();

export const ServerGroupCreateRequestSchema = z
  .object({
    name: z.string().min(1).max(CONVERSATION_NAME_MAX),
    members: z.array(AccountIdSchema).max(500).optional(),
    avatar: z.string().max(CONVERSATION_AVATAR_MAX_DATA_URL_LENGTH).nullable().optional(),
  })
  .strict();

export const ServerGroupCreateResponseSchema = z
  .object({
    conversationId: ConversationIdSchema,
    topicId: TopicIdSchema,
    name: z.string(),
    avatarHash: z.string().nullable(),
  })
  .strict();

export const ServerGroupJoinResponseSchema = z
  .object({
    serverId: ServerIdSchema,
    conversationId: ConversationIdSchema,
    status: z.enum(["member", "pending"]),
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
    targetConversationId: z.string().optional(),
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
    autoApprove: z.boolean().optional(),
  })
  .strict();

export const COMMUNITY_INVITE_DEFAULT_TTL_SECONDS = 24 * 60 * 60;
export const COMMUNITY_INVITE_MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
export const COMMUNITY_INVITE_DEFAULT_MAX_USES = 25;
export const COMMUNITY_INVITE_MAX_USES_CAP = 100;

/** Optional body for POST /v1/servers/:id/invites. Defaults: 24h expiry, 25 uses, autoApprove true. */
export const ServerInviteCreateRequestSchema = z
  .object({
    expiresAt: z.string().min(1).optional(),
    ttlSeconds: z.number().int().min(1).max(COMMUNITY_INVITE_MAX_TTL_SECONDS).optional(),
    maxUses: z.number().int().min(1).max(COMMUNITY_INVITE_MAX_USES_CAP).optional(),
    autoApprove: z.boolean().optional(),
    /** Optional attached group or General in this community that joiners are also added to. */
    targetConversationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export const ServerInviteParamsSchema = z
  .object({
    id: ServerIdSchema,
    code: InviteCodeSchema,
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
    targetConversationId: z.string().nullable().optional(),
  })
  .strict();

export const ServerInvitesListResponseSchema = z
  .object({
    invites: z.array(InviteGetResponseSchema),
  })
  .strict();

export const InvitesRedeemResponseSchema = z
  .object({
    serverId: ServerIdSchema.nullable(),
    conversationId: z.string().nullable().optional(),
    status: z.enum(["pending", "member"]),
    /** Present when the redeemed community invite targets a group. */
    targetConversationId: z.string().optional(),
    /**
     * Outcome for the targeted group: "member" (already in it), "pending" (queued for an
     * admin to complete the MLS add), or "skipped" (target detached/deleted, joiner still
     * awaiting community approval, or the pending queue is full).
     */
    targetGroup: z.enum(["member", "pending", "skipped"]).optional(),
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
export type ServersUpdateRequest = z.infer<typeof ServersUpdateRequestSchema>;
export type ServerGroupSummary = z.infer<typeof ServerGroupSummarySchema>;
export type Server = z.infer<typeof ServerSchema>;
export type ServersListResponse = z.infer<typeof ServersListResponseSchema>;
export type ServerAvatarResponse = z.infer<typeof ServerAvatarResponseSchema>;
export type ServerGroupCreateRequest = z.infer<typeof ServerGroupCreateRequestSchema>;
export type ServerGroupCreateResponse = z.infer<typeof ServerGroupCreateResponseSchema>;
export type ServerGroupJoinResponse = z.infer<typeof ServerGroupJoinResponseSchema>;
export type ServersChannelCreateRequest = z.infer<typeof ServersChannelCreateRequestSchema>;
export type ServersInviteResponse = z.infer<typeof ServersInviteResponseSchema>;
export type ServerInviteCreateRequest = z.infer<typeof ServerInviteCreateRequestSchema>;
export type InvitesCreateRequest = z.infer<typeof InvitesCreateRequestSchema>;
export type InviteGetResponse = z.infer<typeof InviteGetResponseSchema>;
export type ServerInvitesListResponse = z.infer<typeof ServerInvitesListResponseSchema>;
export type InvitesRedeemResponse = z.infer<typeof InvitesRedeemResponseSchema>;
export type ServersRoleRequest = z.infer<typeof ServersRoleRequestSchema>;
export type ServersPendingResponse = z.infer<typeof ServersPendingResponseSchema>;
