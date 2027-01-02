import { z } from "zod";

/** Spec error envelope: `{"error":{"code":"…","message":"…"}}`. */
export const ErrorBodySchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1),
        message: z.string(),
      })
      .strict(),
  })
  .strict();

export type ErrorBody = z.infer<typeof ErrorBodySchema>;

export const ErrorCode = {
  INVALID_ACCOUNT: "INVALID_ACCOUNT",
  INVALID_REQUEST: "INVALID_REQUEST",
  UNAUTHORIZED: "UNAUTHORIZED",
  DEVICE_NOT_ACTIVE: "DEVICE_NOT_ACTIVE",
  CHALLENGE_INVALID: "CHALLENGE_INVALID",
  CHALLENGE_REPLAY: "CHALLENGE_REPLAY",
  DEVICE_LIMIT_REACHED: "DEVICE_LIMIT_REACHED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  RATE_LIMITED: "RATE_LIMITED",
  FORBIDDEN: "FORBIDDEN",
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  INVITE_EXPIRED: "INVITE_EXPIRED",
  INVITE_REVOKED: "INVITE_REVOKED",
  NOTIFY_DAPP_UNAUTHORIZED: "NOTIFY_DAPP_UNAUTHORIZED",
  NOTIFY_UNSUBSCRIBED: "NOTIFY_UNSUBSCRIBED",
  NOTIFY_CONSENT_PENDING: "NOTIFY_CONSENT_PENDING",
  NOTIFY_DEVICES_CHANGED: "NOTIFY_DEVICES_CHANGED",
  NOTIFY_IDEMPOTENCY_CONFLICT: "NOTIFY_IDEMPOTENCY_CONFLICT",
  UNAVAILABLE: "UNAVAILABLE",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
