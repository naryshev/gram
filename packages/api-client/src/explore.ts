import { z } from "zod";
import { AccountIdSchema } from "./primitives.js";
import { ServerIdSchema } from "./servers.js";

export const EXPLORE_DEFAULT_LIMIT = 25;
export const EXPLORE_MAX_LIMIT = 100;
export const EXPLORE_QUERY_MAX = 128;

export const ExploreWalletFilterSchema = z.enum(["all", "on_gram", "named", "nft_holders"]);

export const ExploreLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(EXPLORE_MAX_LIMIT)
  .default(EXPLORE_DEFAULT_LIMIT);

export const ExploreCursorSchema = z.string().min(1).max(512);

export const ExploreWalletsQuerySchema = z
  .object({
    q: z.string().max(EXPLORE_QUERY_MAX).optional(),
    filter: ExploreWalletFilterSchema.default("all"),
    tokenId: AccountIdSchema.optional(),
    cursor: ExploreCursorSchema.optional(),
    limit: ExploreLimitSchema,
  })
  .strict();

export const ExploreWalletSchema = z
  .object({
    account: AccountIdSchema,
    onGram: z.boolean(),
    handle: z.string().nullable(),
    avatarUrl: z.string().nullable(),
    hbarBalanceTinybar: z.string().nullable(),
    nftTokenIds: z.array(AccountIdSchema),
    lastActiveAt: z.string().nullable(),
    indexedAt: z.string().min(1),
  })
  .strict();

export const ExploreWalletsResponseSchema = z
  .object({
    items: z.array(ExploreWalletSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

export const ExploreWalletLookupParamsSchema = z
  .object({
    accountOrHandle: z.string().min(1).max(128),
  })
  .strict();

export const ExploreWalletLookupResponseSchema = z
  .object({
    wallet: ExploreWalletSchema,
  })
  .strict();

export const ExploreServersQuerySchema = z
  .object({
    q: z.string().max(EXPLORE_QUERY_MAX).optional(),
    cursor: ExploreCursorSchema.optional(),
    limit: ExploreLimitSchema,
  })
  .strict();

export const ExploreServerSchema = z
  .object({
    id: ServerIdSchema,
    name: z.string().min(1),
    description: z.string(),
    memberCount: z.number().int().min(0),
    channelCount: z.number().int().min(0),
    createdAt: z.string().min(1),
  })
  .strict();

export const ExploreServersResponseSchema = z
  .object({
    items: z.array(ExploreServerSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();

export type ExploreWalletFilter = z.infer<typeof ExploreWalletFilterSchema>;
export type ExploreWalletsQuery = z.infer<typeof ExploreWalletsQuerySchema>;
export type ExploreWallet = z.infer<typeof ExploreWalletSchema>;
export type ExploreWalletsResponse = z.infer<typeof ExploreWalletsResponseSchema>;
export type ExploreWalletLookupResponse = z.infer<typeof ExploreWalletLookupResponseSchema>;
export type ExploreServersQuery = z.infer<typeof ExploreServersQuerySchema>;
export type ExploreServer = z.infer<typeof ExploreServerSchema>;
export type ExploreServersResponse = z.infer<typeof ExploreServersResponseSchema>;
