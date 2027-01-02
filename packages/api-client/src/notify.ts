import { z } from "zod";
import { DirectoryResponseSchema } from "./devices.js";
import {
  AccountIdSchema,
  AccountKeyTypeSchema,
  DeviceIdSchema,
  SignatureSchema,
  UnpaddedBase64UrlSchema,
  WalletSignatureSchema,
  decodedBase64UrlLength,
} from "./primitives.js";

export const NOTIFY_HPKE_SUITE = "HPKE-v1-0020-0001-0001" as const;
export const NOTIFY_PLAINTEXT_BUCKETS = [512, 1024, 2048, 4592] as const;
export const NOTIFY_CT_BUCKETS = [528, 1040, 2064, 4608] as const;
export const NOTIFY_MAX_CT_BYTES = 4608;
export const NOTIFY_MAX_BODY_BYTES = 40 * 1024;
export const NOTIFY_MAX_CONTENT_JSON_BYTES = 4096;

const DAPP_ID = /^dapp_[0-9a-f]{32}$/;
const NOTIFICATION_ID = /^ntf_[0-9a-f]{32}$/;
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const NOTIFY_IDEMPOTENCY = /^[A-Za-z0-9_-]{16,80}$/;
const PRINTABLE_ASCII_TRIMMED = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const IPV4_LITERAL = /^(\d{1,3}\.){3}\d{1,3}$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidNotifyDomain(host: string): boolean {
  if (host.length < 1 || host.length > 253) return false;
  if (host.includes(":") || host.includes("/") || host.includes("*") || host.endsWith(".")) return false;
  if (IPV4_LITERAL.test(host)) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (labels.every((label) => /^\d+$/.test(label))) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

function b64Bytes(len: number, label: string) {
  return UnpaddedBase64UrlSchema.refine((v) => decodedBase64UrlLength(v) === len, {
    message: `${label} must decode to ${len} bytes`,
  });
}

export const DappIdSchema = z.string().regex(DAPP_ID, "dappId must be dapp_<32 lowercase hex>");
export const NotificationIdSchema = z
  .string()
  .regex(NOTIFICATION_ID, "notificationId must be ntf_<32 lowercase hex>");
export const UtcSecondSchema = z.string().regex(UTC_SECOND, "timestamp must be YYYY-MM-DDTHH:MM:SSZ");
export const NotifyCategorySchema = z.enum(["security", "service", "update"]);
export const DappStatusSchema = z.enum(["pending", "approved", "rejected", "suspended"]);
export const DappSenderClassSchema = z.enum(["standard", "official"]);
export const SubscriptionStateSchema = z.enum([
  "none",
  "request",
  "allowed",
  "muted",
  "unsubscribed",
]);
export const NotifyBoxSchema = z.enum(["inbox", "requests"]);
export const NotifyIdempotencyKeySchema = z
  .string()
  .regex(NOTIFY_IDEMPOTENCY, "idempotencyKey must be 16..80 URL-safe characters");
export const NotifyChallengeIdSchema = b64Bytes(16, "challengeId");
export const NotifyX25519PubKeySchema = b64Bytes(32, "publicKey");
export const NotifyEd25519PubKeySchema = b64Bytes(32, "signingPublicKey");
export const NotifySigningKeyIdSchema = z
  .string()
  .length(22, "signingKeyId must be 22 characters")
  .pipe(UnpaddedBase64UrlSchema);
export const DappNameSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(PRINTABLE_ASCII_TRIMMED, "name must be trimmed printable ASCII");
export const NotifyDomainSchema = z
  .string()
  .refine(isValidNotifyDomain, { message: "domain must be a lowercase ASCII hostname" });
export const NotifyDomainsSchema = z
  .array(NotifyDomainSchema)
  .min(1)
  .max(5)
  .refine((arr) => new Set(arr).size === arr.length, { message: "domains must be unique" });

export const CapabilitiesResponseSchema = z
  .object({
    notifyApi: z.boolean(),
  })
  .strict();

export const DappSigningKeySchema = z
  .object({
    keyId: NotifySigningKeyIdSchema,
    publicKey: NotifyEd25519PubKeySchema,
    alg: z.literal("Ed25519"),
  })
  .strict();

export const DappRegistrationProofSchema = z
  .object({
    text: z.string().min(1),
    walletSignature: WalletSignatureSchema,
    walletKeyType: AccountKeyTypeSchema,
    walletPublicKeyHex: z.string().regex(/^[0-9a-f]+$/),
  })
  .strict();

export const DappSchema = z
  .object({
    dappId: DappIdSchema,
    name: DappNameSchema,
    account: AccountIdSchema,
    domains: NotifyDomainsSchema,
    status: DappStatusSchema,
    senderClass: DappSenderClassSchema,
    signingKey: DappSigningKeySchema,
    registration: DappRegistrationProofSchema,
    signingKeySignature: SignatureSchema,
    revision: z.number().int().min(1),
    approvedAt: UtcSecondSchema.nullable(),
  })
  .strict();

export const DappRegistryChallengeRequestSchema = z
  .object({
    account: AccountIdSchema,
    name: DappNameSchema,
    domains: NotifyDomainsSchema,
    signingPublicKey: NotifyEd25519PubKeySchema,
  })
  .strict();

export const DappRegistryChallengeResponseSchema = z
  .object({
    challengeId: NotifyChallengeIdSchema,
    dappId: DappIdSchema,
    text: z.string().min(1),
    expiresAt: UtcSecondSchema,
  })
  .strict();

export const DappRegisterRequestSchema = z
  .object({
    challengeId: NotifyChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
    signingKeySignature: SignatureSchema,
  })
  .strict();

export const DappIdParamsSchema = z
  .object({
    dappId: DappIdSchema,
  })
  .strict();

export const NotifyPaginationQuerySchema = z
  .object({
    cursor: UnpaddedBase64UrlSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const AdminDappsListQuerySchema = NotifyPaginationQuerySchema.extend({
  status: DappStatusSchema.optional(),
}).strict();

export const AdminDappsListResponseSchema = z
  .object({
    dapps: z.array(DappSchema),
    nextCursor: UnpaddedBase64UrlSchema.nullable(),
  })
  .strict();

export const AdminNotifyActionSchema = z.enum(["approve", "reject", "suspend", "setSenderClass"]);

export const AdminNotifyChallengeRequestSchema = z
  .object({
    action: AdminNotifyActionSchema,
    dappId: DappIdSchema,
    revision: z.number().int().min(1),
  })
  .strict();

export const AdminNotifyChallengeResponseSchema = z
  .object({
    challengeId: NotifyChallengeIdSchema,
    text: z.string().min(1),
    expiresAt: UtcSecondSchema,
  })
  .strict();

export const AdminDappApproveRequestSchema = z
  .object({
    revision: z.number().int().min(1),
    challengeId: NotifyChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
    senderClass: DappSenderClassSchema.optional(),
    auditNote: z.string().min(1).max(200).optional(),
  })
  .strict();

export const AdminDappActionRequestSchema = z
  .object({
    revision: z.number().int().min(1),
    challengeId: NotifyChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
    auditNote: z.string().min(1).max(200).optional(),
  })
  .strict();

export const AdminDappSenderClassRequestSchema = z
  .object({
    revision: z.number().int().min(1),
    challengeId: NotifyChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
    senderClass: DappSenderClassSchema,
    auditNote: z.string().min(1).max(200).optional(),
  })
  .strict();

export const NotifyAuthChallengeRequestSchema = z
  .object({
    dappId: DappIdSchema,
  })
  .strict();

export const NotifyAuthChallengeResponseSchema = z
  .object({
    challengeId: NotifyChallengeIdSchema,
    text: z.string().min(1),
    expiresAt: UtcSecondSchema,
  })
  .strict();

export const NotifyAuthKeysRequestSchema = z
  .object({
    challengeId: NotifyChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
  })
  .strict();

export const NotifyAuthKeyResponseSchema = z
  .object({
    keyId: z.string().regex(/^[0-9a-f]{32}$/),
    apiKey: z.string().regex(/^gnk_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/),
    scope: z.literal("notify:send"),
    dappId: DappIdSchema,
    expiresAt: UtcSecondSchema,
  })
  .strict();

export const NotifyAuthRotateRequestSchema = z.object({}).strict();

export const NotifyAuthRevokeAllResponseSchema = z
  .object({
    revoked: z.number().int().min(0),
  })
  .strict();

export const NotifyDeviceKeyPutRequestSchema = z
  .object({
    publicKey: NotifyX25519PubKeySchema,
    signature: SignatureSchema,
  })
  .strict();

export const NotifyDeviceKeySchema = z
  .object({
    account: AccountIdSchema,
    deviceId: DeviceIdSchema,
    publicKey: NotifyX25519PubKeySchema,
    signature: SignatureSchema,
  })
  .strict();

export const NotifyRecipientParamsSchema = z
  .object({
    account: AccountIdSchema,
  })
  .strict();

export const NotifyRecipientLookupResponseSchema = z
  .object({
    account: AccountIdSchema,
    devices: z.array(NotifyDeviceKeySchema).min(1).max(5),
    directory: DirectoryResponseSchema,
  })
  .strict();

export const SealedEnvelopeSchema = z
  .object({
    v: z.literal(1),
    deviceId: DeviceIdSchema,
    suite: z.literal(NOTIFY_HPKE_SUITE),
    signingKeyId: NotifySigningKeyIdSchema,
    enc: b64Bytes(32, "enc"),
    ct: UnpaddedBase64UrlSchema,
  })
  .strict();

export const NotifyContentSchema = z
  .object({
    category: NotifyCategorySchema,
    title: z.string().min(1).max(120),
    body: z.string().max(2000),
    url: z.string().max(512).nullable(),
  })
  .strict();

export const NotifySendRequestSchema = z
  .object({
    to: AccountIdSchema,
    notificationId: NotificationIdSchema,
    timestamp: UtcSecondSchema,
    idempotencyKey: NotifyIdempotencyKeySchema,
    sealed: z.array(SealedEnvelopeSchema).min(1).max(5),
  })
  .strict();

export const NotifySendResponseSchema = z
  .object({
    notificationId: NotificationIdSchema,
    acceptedAt: UtcSecondSchema,
    expiresAt: UtcSecondSchema,
  })
  .strict();

export const NotifySubscriptionSchema = z
  .object({
    dappId: DappIdSchema,
    state: SubscriptionStateSchema,
    updatedAt: UtcSecondSchema.nullable(),
    dapp: DappSchema.nullable(),
  })
  .strict();

export const NotifySubscriptionsListResponseSchema = z
  .object({
    subscriptions: z.array(NotifySubscriptionSchema),
    nextCursor: UnpaddedBase64UrlSchema.nullable(),
  })
  .strict();

export const NotifySubscriptionMutateBodySchema = z.object({}).strict();

export const DeliveredNotificationSchema = z
  .object({
    type: z.literal("dapp_notification"),
    box: NotifyBoxSchema,
    dappId: DappIdSchema,
    to: AccountIdSchema,
    deviceId: DeviceIdSchema,
    notificationId: NotificationIdSchema,
    timestamp: UtcSecondSchema,
    acceptedAt: UtcSecondSchema,
    expiresAt: UtcSecondSchema,
    silent: z.boolean(),
    acked: z.boolean(),
    sealed: SealedEnvelopeSchema,
  })
  .strict();

export const NotifyInboxQuerySchema = NotifyPaginationQuerySchema.extend({
  box: NotifyBoxSchema,
  unacked: z.enum(["true", "false"]).optional(),
}).strict();

export const NotifyInboxResponseSchema = z
  .object({
    notifications: z.array(DeliveredNotificationSchema),
    nextCursor: UnpaddedBase64UrlSchema.nullable(),
  })
  .strict();

export const NotifyInboxItemParamsSchema = z
  .object({
    dappId: DappIdSchema,
    notificationId: NotificationIdSchema,
  })
  .strict();

export const NotifyAckRequestSchema = z
  .object({
    notifications: z
      .array(
        z
          .object({
            dappId: DappIdSchema,
            notificationId: NotificationIdSchema,
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();

export const NotifyAckResponseSchema = z
  .object({
    acked: z.number().int().min(0),
  })
  .strict();

export type CapabilitiesResponse = z.infer<typeof CapabilitiesResponseSchema>;
export type NotifyCategory = z.infer<typeof NotifyCategorySchema>;
export type DappStatus = z.infer<typeof DappStatusSchema>;
export type DappSenderClass = z.infer<typeof DappSenderClassSchema>;
export type SubscriptionState = z.infer<typeof SubscriptionStateSchema>;
export type Dapp = z.infer<typeof DappSchema>;
export type NotifyDeviceKey = z.infer<typeof NotifyDeviceKeySchema>;
export type NotifyRecipientLookupResponse = z.infer<typeof NotifyRecipientLookupResponseSchema>;
export type SealedEnvelope = z.infer<typeof SealedEnvelopeSchema>;
export type NotifyContent = z.infer<typeof NotifyContentSchema>;
export type NotifySendRequest = z.infer<typeof NotifySendRequestSchema>;
export type NotifySendResponse = z.infer<typeof NotifySendResponseSchema>;
export type NotifySubscription = z.infer<typeof NotifySubscriptionSchema>;
export type DeliveredNotification = z.infer<typeof DeliveredNotificationSchema>;

export const AdminAuditEntrySchema = z
  .object({
    id: z.number().int().min(1),
    actorAccount: AccountIdSchema,
    actorDevice: z.string().nullable(),
    action: z.string().min(1),
    dappId: DappIdSchema,
    revision: z.number().int().min(1),
    domainProof: z.unknown().optional(),
    senderClass: DappSenderClassSchema.optional(),
    auditNote: z.string().optional(),
    createdAt: UtcSecondSchema,
  })
  .strict();

export const AdminAuditListResponseSchema = z
  .object({
    entries: z.array(AdminAuditEntrySchema),
    nextCursor: UnpaddedBase64UrlSchema.nullable(),
  })
  .strict();

export type AdminAuditEntry = z.infer<typeof AdminAuditEntrySchema>;
