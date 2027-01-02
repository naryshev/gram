import { z } from "zod";
import {
  AccountIdSchema,
  AccountKeyTypeSchema,
  UnpaddedBase64UrlSchema,
  WalletSignatureSchema,
  decodedBase64UrlLength,
} from "./primitives.js";

const APP_ID = /^dapp_[0-9a-f]{32}$/;
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PRINTABLE_ASCII_TRIMMED = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const IPV4_LITERAL = /^(\d{1,3}\.){3}\d{1,3}$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const KEY_ID = /^[0-9a-f]{32}$/;
const REQUEST_HASH = /^[A-Za-z0-9_-]{43}$/;

export function isValidAppDomain(host: string): boolean {
  if (host.length < 1 || host.length > 253) return false;
  if (host.includes(":") || host.includes("/") || host.includes("*") || host.endsWith(".")) return false;
  if (IPV4_LITERAL.test(host)) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  if (labels.every((label) => /^\d+$/.test(label))) return false;
  const tld = labels[labels.length - 1]!;
  if (/^\d+$/.test(tld) || /^0x[0-9a-f]*$/.test(tld)) return false;
  if (labels.some((label) => label.startsWith("localhost"))) return false;
  if (["internal", "local", "localhost", "localdomain"].includes(tld)) return false;
  if (host === "home.arpa" || host.endsWith(".home.arpa")) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

export function isValidEmbedOrigin(origin: string): boolean {
  const m = /^https:\/\/([^/:]+)(?::([0-9]{1,5}))?$/.exec(origin);
  if (!m) return false;
  if (!isValidAppDomain(m[1]!)) return false;
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (port < 1 || port > 65535 || port === 443 || m[2] !== String(port)) return false;
  }
  return true;
}

export const AppIdSchema = z.string().regex(APP_ID, "appId must be dapp_<32 lowercase hex>");
export const AppUtcSecondSchema = z.string().regex(UTC_SECOND, "timestamp must be YYYY-MM-DDTHH:MM:SSZ");
export const AppChallengeExpiresAtSchema = z.string().regex(UTC_MILLIS, "expiresAt must be ISO-8601 UTC with milliseconds");
export const AppStatusSchema = z.enum(["pending", "approved", "rejected", "suspended"]);
export const AppCapabilitySchema = z.enum(["embed", "context", "webhooks", "business"]);
export const AppCapabilitiesSchema = z
  .array(AppCapabilitySchema)
  .max(4)
  .refine((arr) => new Set(arr).size === arr.length, { message: "capabilities must be unique" });
export const AppKeyScopeSchema = z.enum(["context:write", "webhooks:read", "usage:read"]);
export const AppKeyScopesSchema = z
  .array(AppKeyScopeSchema)
  .min(1)
  .max(3)
  .refine((arr) => new Set(arr).size === arr.length, { message: "scopes must be unique" });
export const AppChallengeIdSchema = UnpaddedBase64UrlSchema.refine((v) => decodedBase64UrlLength(v) === 16, {
  message: "challengeId must decode to 16 bytes",
});
export const AppNameSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(PRINTABLE_ASCII_TRIMMED, "name must be trimmed printable ASCII");
export const AppDomainSchema = z.string().refine(isValidAppDomain, { message: "domain must be a lowercase ASCII hostname" });
export const AppDomainsSchema = z
  .array(AppDomainSchema)
  .min(1)
  .max(5)
  .refine((arr) => new Set(arr).size === arr.length, { message: "domains must be unique" });
export const EmbedOriginSchema = z.string().refine(isValidEmbedOrigin, { message: "origin must be https://host[:port]" });
export const EmbedOriginsSchema = z
  .array(EmbedOriginSchema)
  .max(10)
  .refine((arr) => new Set(arr).size === arr.length, { message: "origins must be unique" });
export const AppKeyIdSchema = z.string().regex(KEY_ID, "keyId must be 32 lowercase hex");
export const AppRequestHashSchema = z.string().regex(REQUEST_HASH, "requestHash must be base64url SHA-256");

const auditNote = z.string().min(1).max(200).optional();
const revision = z.number().int().min(1);

export const AppRegistrationProofSchema = z
  .object({
    text: z.string().min(1),
    walletSignature: WalletSignatureSchema,
    walletKeyType: AccountKeyTypeSchema,
    walletPublicKeyHex: z.string().regex(/^[0-9a-f]+$/),
  })
  .strict();

export const AppSchema = z
  .object({
    appId: AppIdSchema,
    name: AppNameSchema,
    account: AccountIdSchema,
    domains: AppDomainsSchema,
    capabilities: AppCapabilitiesSchema,
    embedOrigins: EmbedOriginsSchema,
    status: AppStatusSchema,
    registration: AppRegistrationProofSchema,
    revision,
    approvedAt: AppUtcSecondSchema.nullable(),
    domainsVerifiedAt: AppUtcSecondSchema.nullable(),
  })
  .strict();

export const AppApprovalSchema = z
  .object({
    adminAccount: AccountIdSchema,
    text: z.string().min(1),
    walletSignature: WalletSignatureSchema,
    revision,
    capabilities: AppCapabilitiesSchema,
  })
  .strict();

export const PublicAppSchema = AppSchema.extend({ approval: AppApprovalSchema }).strict();

export const AppRegistryChallengeRequestSchema = z
  .object({ account: AccountIdSchema, name: AppNameSchema, domains: AppDomainsSchema })
  .strict();

export const AppChallengeResponseSchema = z
  .object({ challengeId: AppChallengeIdSchema, text: z.string().min(1), expiresAt: AppChallengeExpiresAtSchema })
  .strict();

export const AppRegistryChallengeResponseSchema = AppChallengeResponseSchema.extend({ appId: AppIdSchema }).strict();

export const AppRegisterRequestSchema = z
  .object({ challengeId: AppChallengeIdSchema, walletSignature: WalletSignatureSchema })
  .strict();

export const AppIdParamsSchema = z.object({ appId: AppIdSchema }).strict();
export const AppKeyParamsSchema = z.object({ appId: AppIdSchema, keyId: AppKeyIdSchema }).strict();

export const AppPaginationQuerySchema = z
  .object({
    cursor: UnpaddedBase64UrlSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const AdminAppsListQuerySchema = AppPaginationQuerySchema.extend({ status: AppStatusSchema.optional() }).strict();
export const AdminAppsListResponseSchema = z
  .object({ apps: z.array(AppSchema), nextCursor: UnpaddedBase64UrlSchema.nullable() })
  .strict();
export const OwnerAppsResponseSchema = z.object({ apps: z.array(AppSchema) }).strict();

export const AdminAppActionSchema = z.enum(["approve", "reject", "suspend"]);
export const AppApprovalCapabilitiesSchema = AppCapabilitiesSchema.refine((arr) => arr.length > 0, {
  message: "at least one capability is required",
});
export const AdminAppChallengeRequestSchema = z
  .object({
    action: AdminAppActionSchema,
    appId: AppIdSchema,
    revision,
    capabilities: AppApprovalCapabilitiesSchema.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.action === "approve" && (!v.capabilities || v.capabilities.length === 0)) {
      ctx.addIssue({ code: "custom", message: "approve requires at least one capability", path: ["capabilities"] });
    }
    if (v.action !== "approve" && v.capabilities !== undefined) {
      ctx.addIssue({ code: "custom", message: "reject and suspend do not take capabilities", path: ["capabilities"] });
    }
  });
export const AdminAppActionRequestSchema = z
  .object({ revision, challengeId: AppChallengeIdSchema, walletSignature: WalletSignatureSchema, auditNote })
  .strict();
export const AdminAppApproveRequestSchema = AdminAppActionRequestSchema.extend({
  capabilities: AppApprovalCapabilitiesSchema,
}).strict();

export const AdminAppAuditEntrySchema = z
  .object({
    id: z.number().int(),
    actorAccount: AccountIdSchema,
    actorDevice: z.string().nullable(),
    action: z.string(),
    appId: AppIdSchema,
    revision,
    domainProof: z.unknown().optional(),
    capabilities: AppCapabilitiesSchema.optional(),
    auditNote: z.string().optional(),
    createdAt: AppUtcSecondSchema,
  })
  .strict();
export const AdminAppAuditListResponseSchema = z
  .object({ entries: z.array(AdminAppAuditEntrySchema), nextCursor: UnpaddedBase64UrlSchema.nullable() })
  .strict();

export const AppManageActionSchema = z.enum(["update_domains", "update_origins", "update_capabilities", "issue_key"]);
export const AppManageChallengeRequestSchema = z
  .object({ action: AppManageActionSchema, revision, requestHash: AppRequestHashSchema })
  .strict();

export const AppPatchRequestSchema = z
  .object({
    revision,
    challengeId: AppChallengeIdSchema,
    walletSignature: WalletSignatureSchema,
    domains: AppDomainsSchema.optional(),
    embedOrigins: EmbedOriginsSchema.optional(),
    capabilities: AppCapabilitiesSchema.optional(),
  })
  .strict()
  .refine((v) => [v.domains, v.embedOrigins, v.capabilities].filter((x) => x !== undefined).length === 1, {
    message: "exactly one of domains, embedOrigins or capabilities is required",
  });

export const AppKeyIssueRequestSchema = z
  .object({ challengeId: AppChallengeIdSchema, walletSignature: WalletSignatureSchema, scopes: AppKeyScopesSchema })
  .strict();

export const AppKeyIssuedSchema = z
  .object({
    keyId: AppKeyIdSchema,
    apiKey: z.string(),
    scopes: AppKeyScopesSchema,
    appId: AppIdSchema,
    expiresAt: AppUtcSecondSchema,
  })
  .strict();

export const AppKeySummarySchema = z
  .object({
    keyId: AppKeyIdSchema,
    scopes: AppKeyScopesSchema,
    createdAt: AppUtcSecondSchema,
    expiresAt: AppUtcSecondSchema,
    lastUsedAt: AppUtcSecondSchema.nullable(),
    revokedAt: AppUtcSecondSchema.nullable(),
  })
  .strict();
export const AppKeysListResponseSchema = z.object({ keys: z.array(AppKeySummarySchema) }).strict();

export const AppRevokeAllRequestSchema = z
  .object({ challengeId: AppChallengeIdSchema, walletSignature: WalletSignatureSchema })
  .strict();
export const AppRevokeAllResponseSchema = z.object({ revoked: z.number().int().min(0) }).strict();

export const AppAuditEntrySchema = z
  .object({
    id: z.number().int(),
    actorAccount: AccountIdSchema,
    actorDevice: z.string().nullable(),
    action: z.string(),
    revision,
    detail: z.unknown().optional(),
    createdAt: AppUtcSecondSchema,
  })
  .strict();
export const AppAuditListResponseSchema = z
  .object({ entries: z.array(AppAuditEntrySchema), nextCursor: UnpaddedBase64UrlSchema.nullable() })
  .strict();

export const MessagingCapabilitiesResponseSchema = z.object({ messagingApps: z.boolean() }).strict();

export type App = z.infer<typeof AppSchema>;
export type AppStatus = z.infer<typeof AppStatusSchema>;
export type AppCapability = z.infer<typeof AppCapabilitySchema>;
export type AppKeyScope = z.infer<typeof AppKeyScopeSchema>;
