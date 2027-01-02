import { z } from "zod";
import { Sha256B64UrlSchema, UnpaddedBase64UrlSchema } from "./primitives.js";

export const HISTORY_BACKUP_MAX_CHUNK_BYTES = 1024 * 1024;
export const HISTORY_BACKUP_MAX_ACCOUNT_BYTES = 256 * 1024 * 1024;
export const HISTORY_BACKUP_MAX_CHUNKS = 2000;
export const HISTORY_BACKUP_MAX_WRAPPERS = 32;

export const HistoryBackupChunkIdSchema = Sha256B64UrlSchema;

export const HistoryBackupMetadataSchema = z
  .object({
    enabled: z.boolean(),
    totalBytes: z.number().int().min(0),
    chunkCount: z.number().int().min(0),
    lastBackupAt: z.string().nullable(),
    updatedAt: z.string(),
    generation: z.number().int().min(1),
  })
  .strict();

export const HistoryBackupPutMetadataRequestSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict();

export const HistoryBackupKeyIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

export const HistoryBackupPutChunkRequestSchema = z
  .object({
    ciphertext: UnpaddedBase64UrlSchema,
    sha256: Sha256B64UrlSchema,
    keyId: HistoryBackupKeyIdSchema,
  })
  .strict();

export const HistoryBackupChunkRefSchema = z
  .object({
    chunkId: HistoryBackupChunkIdSchema,
    keyId: HistoryBackupKeyIdSchema,
    seq: z.number().int().min(1),
    size: z.number().int().min(1),
    createdAt: z.string(),
  })
  .strict();

export const HistoryBackupListChunksResponseSchema = z
  .object({
    chunks: z.array(HistoryBackupChunkRefSchema),
  })
  .strict();

export const HistoryBackupGetChunkResponseSchema = z
  .object({
    chunkId: HistoryBackupChunkIdSchema,
    keyId: HistoryBackupKeyIdSchema,
    seq: z.number().int().min(1),
    size: z.number().int().min(1),
    createdAt: z.string(),
    ciphertext: UnpaddedBase64UrlSchema,
  })
  .strict();

export const HistoryBackupChunkParamsSchema = z
  .object({
    chunkId: HistoryBackupChunkIdSchema,
  })
  .strict();

export const HistoryBackupPutWrapperRequestSchema = z
  .object({
    ciphertext: UnpaddedBase64UrlSchema,
    sha256: Sha256B64UrlSchema,
    appendChunkIds: z.array(HistoryBackupChunkIdSchema).max(2000).optional(),
  })
  .strict();

export const HistoryBackupWrapperSlotSchema = z
  .string()
  .regex(/^(recovery|manifest:[1-9][0-9]{0,8}|[12]:[0-9a-f]{16})$/);

export const HistoryBackupWrapperRefSchema = z
  .object({
    wrapperId: HistoryBackupChunkIdSchema,
    slot: HistoryBackupWrapperSlotSchema,
    seq: z.number().int().min(1),
    size: z.number().int().min(1),
    revision: z.number().int().min(1),
    createdAt: z.string(),
  })
  .strict();

export const HistoryBackupListWrappersResponseSchema = z
  .object({
    wrappers: z.array(HistoryBackupWrapperRefSchema),
  })
  .strict();

export const HistoryBackupGetWrapperResponseSchema = HistoryBackupWrapperRefSchema.extend({
  ciphertext: UnpaddedBase64UrlSchema,
}).strict();

export const HistoryBackupWrapKeyRequestSchema = z
  .object({
    wrapPk: UnpaddedBase64UrlSchema,
    wrapSig: UnpaddedBase64UrlSchema,
    keyId: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();

export const HistoryBackupDeviceWrapKeySchema = z
  .object({
    deviceId: z.string().regex(/^[0-9a-f]{16}$/),
    wrapPk: UnpaddedBase64UrlSchema.nullable(),
    wrapSig: UnpaddedBase64UrlSchema.nullable(),
    keyId: z.string().regex(/^[0-9a-f]{32}$/).nullable(),
  })
  .strict();

export const HistoryBackupWrapperParamsSchema = z
  .object({
    wrapperId: HistoryBackupChunkIdSchema,
  })
  .strict();

export const HistoryBackupWrapperSlotParamsSchema = z
  .object({
    slot: HistoryBackupWrapperSlotSchema,
  })
  .strict();

export const HistoryBackupDeviceWrapKeysResponseSchema = z
  .object({
    devices: z.array(HistoryBackupDeviceWrapKeySchema),
  })
  .strict();

export type HistoryBackupChunkRef = z.infer<typeof HistoryBackupChunkRefSchema>;
export type HistoryBackupMetadata = z.infer<typeof HistoryBackupMetadataSchema>;
export type HistoryBackupPutMetadataRequest = z.infer<typeof HistoryBackupPutMetadataRequestSchema>;
export type HistoryBackupPutChunkRequest = z.infer<typeof HistoryBackupPutChunkRequestSchema>;
export type HistoryBackupListChunksResponse = z.infer<typeof HistoryBackupListChunksResponseSchema>;
export type HistoryBackupGetChunkResponse = z.infer<typeof HistoryBackupGetChunkResponseSchema>;
export type HistoryBackupListWrappersResponse = z.infer<typeof HistoryBackupListWrappersResponseSchema>;
export type HistoryBackupGetWrapperResponse = z.infer<typeof HistoryBackupGetWrapperResponseSchema>;
export type HistoryBackupDeviceWrapKeysResponse = z.infer<typeof HistoryBackupDeviceWrapKeysResponseSchema>;
