import { z } from "zod";
import { AccountIdSchema, DevicePkSchema, SignatureSchema } from "./primitives.js";

export const AuthChallengeRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePk: DevicePkSchema,
  })
  .strict();

export const AuthChallengeResponseSchema = z
  .object({
    nonce: z.string().min(1),
    text: z.string().min(1),
  })
  .strict();

export const AuthTokenRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePk: DevicePkSchema,
    nonce: z.string().min(1),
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
