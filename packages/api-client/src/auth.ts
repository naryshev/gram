import { z } from "zod";
import { AccountIdSchema, AuthNonceSchema, DevicePkSchema, SignatureSchema } from "./primitives.js";

export const AuthChallengeRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePk: DevicePkSchema,
  })
  .strict();

export const AuthChallengeResponseSchema = z
  .object({
    nonce: AuthNonceSchema,
    text: z.string().min(1),
  })
  .strict();

export const AuthTokenRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePk: DevicePkSchema,
    nonce: AuthNonceSchema,
    sig: SignatureSchema,
  })
  .strict();

export const AuthTokenResponseSchema = z
  .object({
    access: z.string().min(1),
    refresh: z.string().min(1),
  })
  .strict();

/**
 * Refresh is authenticated with the refresh JWT (`Authorization: Bearer`).
 * Rotates the refresh token on every call and returns the new access (and rotated refresh) token.
 */
export const AuthRefreshResponseSchema = z
  .object({
    access: z.string().min(1),
    refresh: z.string().min(1).optional(),
  })
  .strict();

export const AuthLogoutResponseSchema = z
  .object({
    ok: z.literal(true),
  })
  .strict();

export type AuthChallengeRequest = z.infer<typeof AuthChallengeRequestSchema>;
export type AuthChallengeResponse = z.infer<typeof AuthChallengeResponseSchema>;
export type AuthTokenRequest = z.infer<typeof AuthTokenRequestSchema>;
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;
export type AuthRefreshResponse = z.infer<typeof AuthRefreshResponseSchema>;
export type AuthLogoutResponse = z.infer<typeof AuthLogoutResponseSchema>;
