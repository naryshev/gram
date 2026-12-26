import { z } from "zod";
import { UnpaddedBase64UrlSchema } from "./primitives.js";

export const PushKeysSchema = z
  .object({
    p256dh: UnpaddedBase64UrlSchema,
    auth: UnpaddedBase64UrlSchema,
  })
  .strict();

export const PushSubscribeRequestSchema = z
  .object({
    endpoint: z.string().url(),
    keys: PushKeysSchema,
  })
  .strict();

export const PushSubscribeResponseSchema = z
  .object({
    id: z.string().min(1),
  })
  .strict();

export const PushSubscriptionIdParamsSchema = z
  .object({
    id: z.string().min(1),
  })
  .strict();

/** Constant Web Push payload. No topic, no sender (§10.6). */
export const PushPayloadSchema = z
  .object({
    t: z.literal("n"),
  })
  .strict();

export type PushSubscribeRequest = z.infer<typeof PushSubscribeRequestSchema>;
export type PushSubscribeResponse = z.infer<typeof PushSubscribeResponseSchema>;
export type PushPayload = z.infer<typeof PushPayloadSchema>;
