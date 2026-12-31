import { z } from "zod";

/**
 * Per-account chat-list state shared by every device of one wallet.
 * Thread keys are a DM peer account ("0.0.<num>") or a group ("group:<conversationId>").
 */
export const CHAT_THREAD_KEY_PATTERN = /^(0\.0\.[0-9]{1,19}|group:[A-Za-z0-9_-]{1,128})$/;
export const CHAT_STATE_MAX_THREADS = 5000;
export const CHAT_STATE_MAX_SEQ = Number.MAX_SAFE_INTEGER;

export const ChatThreadKeySchema = z
  .string()
  .max(160)
  .regex(CHAT_THREAD_KEY_PATTERN, "thread key must be 0.0.<num> or group:<id>");

export const ChatThreadStateSchema = z
  .object({
    threadKey: ChatThreadKeySchema,
    /** Deleted/hidden from this account's chat list on every device. */
    hidden: z.boolean(),
    /** Highest topic sequence cleared by "Clear chat"; messages at or below it stay hidden. */
    clearedUpToSeq: z.number().int().min(0).max(CHAT_STATE_MAX_SEQ),
    markedUnread: z.boolean(),
    readUpTo: z.number().int().min(0).max(2_147_483_647).nullable(),
    muted: z.boolean().nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

export const ChatThreadStatePatchSchema = z
  .object({
    hidden: z.boolean().optional(),
    clearedUpToSeq: z.number().int().min(0).max(CHAT_STATE_MAX_SEQ).optional(),
    markedUnread: z.boolean().optional(),
    readUpTo: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
    muted: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: "at least one field is required" });

/** Allow-listed, non-secret client settings. The read-receipts toggle stays on /v1/me/settings/read-receipts. */
export const ClientSettingsSchema = z
  .object({
    enterToSend: z.boolean().optional(),
    messageNotifications: z.boolean().optional(),
    groupNotifications: z.boolean().optional(),
    uploadQuality: z.enum(["standard", "hd"]).optional(),
  })
  .strict();

export const ClientSettingsPatchSchema = ClientSettingsSchema.refine(
  (value) => Object.keys(value).length > 0,
  { message: "at least one setting is required" },
);

export const ChatStateResponseSchema = z
  .object({
    threads: z.array(ChatThreadStateSchema),
    settings: ClientSettingsSchema,
    readReceipts: z.boolean(),
    /** Existing server-side accounts.typing_indicators_enabled setting. */
    typingIndicators: z.boolean().optional(),
  })
  .strict();

export const ChatThreadParamsSchema = z.object({ threadKey: ChatThreadKeySchema }).strict();

export type ChatThreadState = z.infer<typeof ChatThreadStateSchema>;
export type ChatThreadStatePatch = z.infer<typeof ChatThreadStatePatchSchema>;
export type ClientSettings = z.infer<typeof ClientSettingsSchema>;
export type ChatStateResponse = z.infer<typeof ChatStateResponseSchema>;
