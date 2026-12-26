import { z } from "zod";
import { AccountIdSchema, DeviceIdSchema, UnpaddedBase64UrlSchema } from "./primitives.js";

export const KEYPACKAGES_PUT_MAX = 50;
export const KEYPACKAGES_CLAIM_BATCH_MAX_ACCOUNTS = 100;
export const KEYPACKAGES_CLAIM_BATCH_MAX_DEVICES = 500;

export const KeyPackagesPutRequestSchema = z
  .object({
    packages: z.array(UnpaddedBase64UrlSchema).min(1).max(KEYPACKAGES_PUT_MAX),
    lastResort: z.boolean().optional(),
  })
  .strict();

export const KeyPackagesPutResponseSchema = z
  .object({
    stored: z.number().int().min(0),
  })
  .strict();

export const KeyPackagesClaimRequestSchema = z
  .object({
    account: AccountIdSchema,
    deviceId: DeviceIdSchema.optional(),
  })
  .strict();

export const KeyPackagesClaimResponseSchema = z
  .object({
    account: AccountIdSchema,
    deviceId: DeviceIdSchema,
    keyPackage: UnpaddedBase64UrlSchema,
    lastResort: z.boolean(),
  })
  .strict();

export const KeyPackagesClaimBatchRequestSchema = z
  .object({
    accounts: z.array(AccountIdSchema).min(1).max(KEYPACKAGES_CLAIM_BATCH_MAX_ACCOUNTS),
  })
  .strict();

export const KeyPackageClaimStatusSchema = z.enum(["ok", "last-resort", "none", "inactive"]);

export const KeyPackagesClaimBatchResultSchema = z
  .object({
    account: AccountIdSchema,
    deviceId: DeviceIdSchema,
    keyPackage: UnpaddedBase64UrlSchema.optional(),
    status: KeyPackageClaimStatusSchema,
  })
  .strict();

export const KeyPackagesClaimBatchResponseSchema = z
  .object({
    results: z.array(KeyPackagesClaimBatchResultSchema).max(KEYPACKAGES_CLAIM_BATCH_MAX_DEVICES),
  })
  .strict();

export const KeyPackagesCountResponseSchema = z
  .object({
    remaining: z.number().int().min(0),
  })
  .strict();

export type KeyPackagesPutRequest = z.infer<typeof KeyPackagesPutRequestSchema>;
export type KeyPackagesPutResponse = z.infer<typeof KeyPackagesPutResponseSchema>;
export type KeyPackagesClaimRequest = z.infer<typeof KeyPackagesClaimRequestSchema>;
export type KeyPackagesClaimResponse = z.infer<typeof KeyPackagesClaimResponseSchema>;
export type KeyPackagesClaimBatchRequest = z.infer<typeof KeyPackagesClaimBatchRequestSchema>;
export type KeyPackagesClaimBatchResponse = z.infer<typeof KeyPackagesClaimBatchResponseSchema>;
export type KeyPackagesCountResponse = z.infer<typeof KeyPackagesCountResponseSchema>;
