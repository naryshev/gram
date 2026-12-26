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
 * Spec §10.1 names the response only as a new access token.
 */
export const AuthRefreshResponseSchema = z
  .object({
    access: z.string().min(1),
  })
  .strict();

export type AuthChallengeRequest = z.infer<typeof AuthChallengeRequestSchema>;
export type AuthChallengeResponse = z.infer<typeof AuthChallengeResponseSchema>;
export type AuthTokenRequest = z.infer<typeof AuthTokenRequestSchema>;
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;
export type AuthRefreshResponse = z.infer<typeof AuthRefreshResponseSchema>;
