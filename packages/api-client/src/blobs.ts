import { z } from "zod";
import {
  BLOB_SIZE_CAPS,
  BlobIdSchema,
  BlobPurposeSchema,
  BlobSizeSchema,
  Sha256B64UrlSchema,
} from "./primitives.js";

export const BlobsCreateRequestSchema = z
  .object({
    size: BlobSizeSchema,
    sha256: Sha256B64UrlSchema,
    purpose: BlobPurposeSchema,
    conversationId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const cap = BLOB_SIZE_CAPS[value.purpose];
    if (value.size > cap) {
      ctx.addIssue({
        code: "custom",
        path: ["size"],
        message: `size exceeds the ${value.purpose} cap of ${cap} bytes`,
      });
    }
  });

export const BlobsCreateResponseSchema = z
  .object({
    blobId: BlobIdSchema,
    uploadUrl: z.string().url(),
  })
  .strict();

export const BlobIdParamsSchema = z
  .object({
    blobId: BlobIdSchema,
  })
  .strict();

export const BlobsPresignDownloadResponseSchema = z
  .object({
    blobId: BlobIdSchema,
    downloadUrl: z.string().url(),
  })
  .strict();

export type BlobsCreateRequest = z.infer<typeof BlobsCreateRequestSchema>;
export type BlobsCreateResponse = z.infer<typeof BlobsCreateResponseSchema>;
export type BlobsPresignDownloadResponse = z.infer<typeof BlobsPresignDownloadResponseSchema>;
