import { z } from "zod";
import {
  AccountIdSchema,
  DeviceIdSchema,
  DevicePkSchema,
  SignatureSchema,
  TopicIdSchema,
  WalletSignatureSchema,
} from "./primitives.js";
import { DeviceListItemSchema } from "./devices.js";

export const WalletSigninInstallationIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,80}$/, "installationId must be 16-80 chars of A-Z a-z 0-9 _ -");

export const WalletSigninNonceSchema = z.string().regex(/^[0-9a-f]{32}$/, "nonce must be 32 lowercase hex chars");

export const WalletSigninNetworkSchema = z.literal("hedera:mainnet");

export const WalletSigninChallengeRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePubKey: DevicePkSchema,
    installationId: WalletSigninInstallationIdSchema,
    network: WalletSigninNetworkSchema.optional(),
    revokeDeviceId: DeviceIdSchema.optional(),
  })
  .strict();

export const WalletSigninChallengeResponseSchema = z
  .object({
    nonce: WalletSigninNonceSchema,
    domain: z.string().min(1),
    network: WalletSigninNetworkSchema,
    issuedAt: z.string().min(1),
    expiresAt: z.string().min(1),
    /** Exact canonical v2 text to sign, verbatim. */
    message: z.string().min(1),
    deviceId: DeviceIdSchema,
    inboxTopic: TopicIdSchema,
    dirTopic: TopicIdSchema,
    revokeDeviceId: DeviceIdSchema.nullable(),
  })
  .strict();

export const WalletSigninVerifyRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePubKey: DevicePkSchema,
    installationId: WalletSigninInstallationIdSchema,
    nonce: WalletSigninNonceSchema,
    /** Base64url Hedera SignatureMap (or bare signature), as for device registration. */
    signature: WalletSignatureSchema.refine((value) => value.length <= 4096, {
    message: "signature must be at most 4096 characters",
  }),
    /** Device Ed25519 signature over "gram/login-device/v2\n" + message. */
    deviceSignature: SignatureSchema,
    signatureType: z.enum(["ed25519", "ecdsa_secp256k1"]).optional(),
    domain: z.string().min(1).optional(),
    expiresAt: z.string().min(1).optional(),
    network: WalletSigninNetworkSchema.optional(),
  })
  .strict();

export const WalletSigninVerifyResponseSchema = z
  .object({
    access: z.string().min(1),
    refresh: z.string().min(1),
    deviceId: DeviceIdSchema,
    replaced: z.boolean(),
  })
  .strict();

export const WalletSigninDeviceCapResponseSchema = z
  .object({
    error: z.object({ code: z.literal("DEVICE_CAP"), message: z.string() }).strict(),
    /** Public directory fields only; device labels are never returned before authentication. */
    devices: z.array(DeviceListItemSchema.omit({ label: true, revokedAt: true })),
  })
  .strict();

export type WalletSigninChallengeRequest = z.infer<typeof WalletSigninChallengeRequestSchema>;
export type WalletSigninChallengeResponse = z.infer<typeof WalletSigninChallengeResponseSchema>;
export type WalletSigninVerifyRequest = z.infer<typeof WalletSigninVerifyRequestSchema>;
export type WalletSigninVerifyResponse = z.infer<typeof WalletSigninVerifyResponseSchema>;
export type WalletSigninDeviceCapResponse = z.infer<typeof WalletSigninDeviceCapResponseSchema>;
