import { z } from "zod";
import { AccountIdSchema } from "./primitives.js";

/** Min and max per-call count accepted on POST /v1/pending-dms (server clamps to this range). */
export const PENDING_DM_COUNT_MIN = 1;
export const PENDING_DM_COUNT_MAX = 50;
/** Hard cap on total client-reported message_count per (sender, recipient) row. */
export const PENDING_DM_TOTAL_COUNT_CAP = 500;
/** Max active (unflushed, unexpired) pending DM recipients per sender. */
export const PENDING_DM_MAX_RECIPIENTS_PER_SENDER = 50;
/** Max queued pending DM messages reported per sender per UTC day. */
export const PENDING_DM_MAX_MESSAGES_PER_SENDER_DAY = 200;
/**
 * Max distinct active pending senders per recipient (anti-spam).
 * When full, the oldest active row from a sender with no DM conversation or
 * accepted friendship with the recipient is evicted to admit the new sender;
 * if every active row is from a related sender, the upsert is rejected (429).
 */
export const PENDING_DM_MAX_SENDERS_PER_RECIPIENT = 100;
/** Expiry window for pending DM records. */
export const PENDING_DM_TTL_DAYS = 30;

export const PendingDmIdParamsSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, "id must be an opaque token"),
  })
  .strict();

export const PendingDmSenderParamsSchema = z
  .object({
    sender: AccountIdSchema,
  })
  .strict();

export const PendingDmUpsertRequestSchema = z
  .object({
    recipient: AccountIdSchema,
    /** Client-reported count of newly queued messages; clamped to 1..50 server-side. */
    count: z.number().int().min(1).max(10_000).default(1),
  })
  .strict();

export const PendingDmOutgoingSchema = z.object({
  id: z.string().min(1).max(64),
  recipient: AccountIdSchema,
  count: z.number().int().min(1).max(PENDING_DM_TOTAL_COUNT_CAP),
  firstAt: z.string().datetime(),
  lastAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  recipientReady: z.boolean(),
});

export const PendingDmIncomingSchema = z.object({
  sender: AccountIdSchema,
  count: z.number().int().min(1).max(PENDING_DM_TOTAL_COUNT_CAP),
  firstAt: z.string().datetime(),
});

export const PendingDmUpsertResponseSchema = z.object({
  pending: PendingDmOutgoingSchema,
});

export const PendingDmsListResponseSchema = z.object({
  outgoing: z.array(PendingDmOutgoingSchema),
  incoming: z.array(PendingDmIncomingSchema),
});

export const PendingDmFlushedResponseSchema = z.object({
  flushed: z.literal(true),
  id: z.string().min(1).max(64),
});

export type PendingDmUpsertRequest = z.input<typeof PendingDmUpsertRequestSchema>;
export type PendingDmOutgoing = z.infer<typeof PendingDmOutgoingSchema>;
export type PendingDmIncoming = z.infer<typeof PendingDmIncomingSchema>;
export type PendingDmUpsertResponse = z.infer<typeof PendingDmUpsertResponseSchema>;
export type PendingDmsListResponse = z.infer<typeof PendingDmsListResponseSchema>;
export type PendingDmFlushedResponse = z.infer<typeof PendingDmFlushedResponseSchema>;

export const PendingDmDismissResponseSchema = z.object({
  dismissed: z.literal(true),
  sender: AccountIdSchema,
});
export type PendingDmDismissResponse = z.infer<typeof PendingDmDismissResponseSchema>;
