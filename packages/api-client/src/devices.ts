import { z } from "zod";
import {
  AccountIdSchema,
  AccountKeyTypeSchema,
  ConsensusTimestampSchema,
  DeviceIdSchema,
  DevicePkSchema,
  DeviceStatusSchema,
  NetworkSchema,
  SequenceSchema,
  TopicIdSchema,
  UnpaddedBase64UrlSchema,
  WalletSignatureSchema,
} from "./primitives.js";

export const DEVICE_LABEL_MAX = 80;

export const DeviceLabelSchema = z.string().max(DEVICE_LABEL_MAX).nullable();

export const DevicesPrepareRequestSchema = z
  .object({
    account: AccountIdSchema,
    devicePk: DevicePkSchema,
    deviceLabel: DeviceLabelSchema.optional(),
  })
  .strict();

export const DevicesPrepareResponseSchema = z
  .object({
    inboxTopic: TopicIdSchema,
    dirTopic: TopicIdSchema,
    network: NetworkSchema,
    template: z.string().min(1),
  })
  .strict();

export const DevicesRegisterRequestSchema = z
  .object({
    text: z.string().min(1),
    sig: WalletSignatureSchema,
    keyType: AccountKeyTypeSchema,
    deviceLabel: DeviceLabelSchema.optional(),
  })
  .strict();

export const DevicesRegisterResponseSchema = z
  .object({
    sequence: SequenceSchema,
    consensusTimestamp: ConsensusTimestampSchema,
    inboxTopic: TopicIdSchema.optional(),
  })
  .strict();

export const DevicesRevokeRequestSchema = z
  .object({
    envelope: UnpaddedBase64UrlSchema,
  })
  .strict();

export const DevicesRevokeResponseSchema = z
  .object({
    sequence: SequenceSchema,
  })
  .strict();

export const DeviceListItemSchema = z
  .object({
    deviceId: DeviceIdSchema,
    label: z.string().max(40).optional(),
    inboxTopic: TopicIdSchema,
    linkedAt: z.string().min(1),
    revokedAt: z.string().min(1).optional(),
  })
  .strict();

export const DevicesListResponseSchema = z.array(DeviceListItemSchema);

export const DeviceIdParamsSchema = z
  .object({
    deviceId: DeviceIdSchema,
  })
  .strict();

export const DevicesLabelRequestSchema = z
  .object({
    label: z.string().min(1).max(40),
  })
  .strict();

export const DevicesLabelResponseSchema = z
  .object({
    deviceId: DeviceIdSchema,
    label: z.string().max(40),
  })
  .strict();

export const DirectoryAccountParamsSchema = z
  .object({
    account: AccountIdSchema,
  })
  .strict();

export const DirectoryBindingSchema = z
  .object({
    text: z.string().min(1),
    sig: WalletSignatureSchema,
    keyType: AccountKeyTypeSchema,
  })
  .strict();

export const DirectoryHcsSchema = z
  .object({
    topicId: TopicIdSchema,
    sequence: SequenceSchema,
    consensusTimestamp: ConsensusTimestampSchema,
  })
  .strict();

export const DirectoryRevocationSchema = z
  .object({
    envelope: UnpaddedBase64UrlSchema,
    hcs: DirectoryHcsSchema,
  })
  .strict();

export const DirectoryDeviceSchema = z
  .object({
    deviceId: DeviceIdSchema,
    binding: DirectoryBindingSchema,
    hcs: DirectoryHcsSchema,
    status: DeviceStatusSchema,
    revocation: DirectoryRevocationSchema.optional(),
    deviceLabel: DeviceLabelSchema.optional(),
  })
  .strict();

export const DirectoryResponseSchema = z
  .object({
    devices: z.array(DirectoryDeviceSchema),
    inboxTopics: z.record(DeviceIdSchema, TopicIdSchema),
  })
  .strict();

export const DirectoryBatchQuerySchema = z
  .object({
    accounts: z.string().min(1),
  })
  .strict();

export const DirectoryBatchResponseSchema = z
  .object({
    results: z.array(
      z
        .object({
          account: AccountIdSchema,
          directory: DirectoryResponseSchema,
        })
        .strict(),
    ),
  })
  .strict();

export const DirectorySubmitRequestSchema = z
  .object({
    envelope: UnpaddedBase64UrlSchema.optional(),
    text: z.string().min(1).optional(),
    sig: WalletSignatureSchema.optional(),
    keyType: AccountKeyTypeSchema.optional(),
    deviceLabel: DeviceLabelSchema.optional(),
  })
  .strict();

export const DirectoryBatchRequestSchema = z
  .object({
    accounts: z.array(AccountIdSchema).min(1).max(50),
  })
  .strict();

export const DIRECTORY_BATCH_MAX = 50;

export type DevicesPrepareRequest = z.infer<typeof DevicesPrepareRequestSchema>;
export type DevicesPrepareResponse = z.infer<typeof DevicesPrepareResponseSchema>;
export type DevicesRegisterRequest = z.infer<typeof DevicesRegisterRequestSchema>;
export type DevicesRegisterResponse = z.infer<typeof DevicesRegisterResponseSchema>;
export type DevicesRevokeRequest = z.infer<typeof DevicesRevokeRequestSchema>;
export type DevicesRevokeResponse = z.infer<typeof DevicesRevokeResponseSchema>;
export type DevicesListResponse = z.infer<typeof DevicesListResponseSchema>;
export type DevicesLabelRequest = z.infer<typeof DevicesLabelRequestSchema>;
export type DirectoryRevocation = z.infer<typeof DirectoryRevocationSchema>;
export type DirectoryDevice = z.infer<typeof DirectoryDeviceSchema>;
export type DirectoryResponse = z.infer<typeof DirectoryResponseSchema>;
export type DirectoryBatchResponse = z.infer<typeof DirectoryBatchResponseSchema>;
export type DirectorySubmitRequest = z.infer<typeof DirectorySubmitRequestSchema>;
export type DirectoryBatchRequest = z.infer<typeof DirectoryBatchRequestSchema>;
