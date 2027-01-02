import { decodeBase64Url, MAX_BLOB_ATTACHMENT, MAX_BLOB_BODY, MAX_BLOB_MLS } from "@gram/protocol";
import { z } from "zod";

/** Signed int64 max. Hedera entity-id numbers are capped here (§4.2). */
export const INT64_MAX = 9223372036854775807n;

const ACCOUNT_ID = /^0\.0\.(0|[1-9][0-9]*)$/;
const DEVICE_ID = /^[0-9a-f]{16}$/;
const CONSENSUS_TIMESTAMP = /^(0|[1-9][0-9]*)\.[0-9]{9}$/;
const UNPADDED_BASE64URL = /^[A-Za-z0-9_-]+$/;

export function isAccountId(value: string): boolean {
  if (!ACCOUNT_ID.test(value)) return false;
  const num = value.slice(4);
  if (num.length > 19) return false;
  return BigInt(num) <= INT64_MAX;
}

export function isTopicId(value: string): boolean {
  return isAccountId(value);
}

export function isDeviceId(value: string): boolean {
  return DEVICE_ID.test(value);
}

export function decodedBase64UrlLength(value: string): number | null {
  const bytes = decodeBase64Url(value);
  return bytes === null ? null : bytes.length;
}

/**
 * Native Hedera account `0.0.<num>`. Shard and realm are `0`. `num` has no
 * leading zeros and fits in signed int64. A `0x…` EVM address is rejected.
 */
export const AccountIdSchema = z
  .string()
  .refine(isAccountId, { message: "account must be 0.0.<num> with an int64-capped number" });

/** Topic id. Same `0.0.<num>` form and int64 cap as an account id (§4.2). */
export const TopicIdSchema = z
  .string()
  .refine(isTopicId, { message: "topic id must be 0.0.<num> with an int64-capped number" });

/** `device-id`: exactly 16 lowercase hex characters (§4.3). */
export const DeviceIdSchema = z
  .string()
  .regex(DEVICE_ID, "device-id must be 16 lowercase hex characters");

/**
 * Unpadded base64url. Rejects `=`, `+`, `/`, hex-only padding mistakes, and a
 * non-canonical encoding (decode then re-encode must match).
 */
export const UnpaddedBase64UrlSchema = z
  .string()
  .refine(
    (value) =>
      value.length > 0 && UNPADDED_BASE64URL.test(value) && decodeBase64Url(value) !== null,
    { message: "must be unpadded base64url" },
  );

function bytesOfLength(length: number, label: string) {
  return UnpaddedBase64UrlSchema.refine((value) => decodedBase64UrlLength(value) === length, {
    message: `${label} must decode to ${length} bytes`,
  });
}

/** 32-byte Ed25519 device public key, unpadded base64url (43 characters). */
export const DevicePkSchema = bytesOfLength(32, "devicePk");

/**
 * Device Ed25519 signature: unpadded base64url of 64 bytes (86 characters).
 * Hex is rejected because a 128-char hex string does not decode to 64 bytes.
 * The wallet-only even-length hex-alphabet rule is not applied here: a 64-byte
 * signature encodes to 86 characters, which is even, and a valid encoding may
 * use only the hex alphabet (for example 64 zero bytes).
 */
export const SignatureSchema = bytesOfLength(64, "sig").refine((value) => value.length === 86, {
  message: "sig must be 86 characters of unpadded base64url",
});

/** Wallet SignatureMap after adapter normalization: unpadded base64url, not hex. */
export const MAX_WALLET_SIGNATURE_LENGTH = 4096;
export const WalletSignatureSchema = z
  .string()
  .max(MAX_WALLET_SIGNATURE_LENGTH)
  .pipe(UnpaddedBase64UrlSchema)
  .refine(
  (value) => !(value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value)),
  { message: "sig must be unpadded base64url" },
);

/**
 * Off-chain pointer digest in JSON/REST: unpadded base64url of the raw 32-byte
 * SHA-256 (43 characters, no `=` padding). Raw 32 bytes exist only inside the
 * binary envelope (§6.1, §10.5).
 */
export const Sha256B64UrlSchema = bytesOfLength(32, "sha256").refine(
  (value) => value.length === 43,
  {
    message: "sha256 must be 43 characters of unpadded base64url",
  },
);

/**
 * `blobId`: exactly 22 unpadded base64url characters, decoding to 16 bytes.
 */
export const BlobIdSchema = z
  .string()
  .length(22, "blobId must be exactly 22 characters")
  .refine(
    (value) => {
      if (!UNPADDED_BASE64URL.test(value)) return false;
      const bytes = decodeBase64Url(value);
      return bytes !== null && bytes.length === 16;
    },
    { message: "blobId must be 22 characters of unpadded base64url" },
  );

/** Auth challenge nonce: 16 random bytes as 22-char unpadded base64url. */
export const AuthNonceSchema = BlobIdSchema;

export const BlobPurposeSchema = z.enum(["body", "mls", "attachment"]);

export const BLOB_SIZE_CAPS = {
  body: MAX_BLOB_BODY,
  mls: MAX_BLOB_MLS,
  attachment: MAX_BLOB_ATTACHMENT,
} as const;

/** Positive integer size. `0` is invalid. Caps are applied per purpose. */
export const BlobSizeSchema = z
  .number()
  .int()
  .min(1, "size must be a positive integer >= 1")
  .max(MAX_BLOB_ATTACHMENT);

export const NetworkSchema = z.literal("mainnet");

export const AccountKeyTypeSchema = z.enum(["ed25519", "ecdsa"]);

export const DeviceStatusSchema = z.enum(["active", "revoked"]);

/** Hedera consensus timestamp `"seconds.nanos"` with 9 fractional digits. */
export const ConsensusTimestampSchema = z
  .string()
  .regex(CONSENSUS_TIMESTAMP, 'consensus timestamp must be "seconds.nanos"');

/** Raw HCS chunk sequence: safe integer in `1` … `2^53−1`. */
export const SequenceSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/** `after` cursor: `0` means from the start; otherwise a raw chunk sequence. */
export const AfterSequenceSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const ConversationIdSchema = z.string().min(1).max(128);

export const IdempotencyKeySchema = z.string().min(1).max(256);

export type AccountId = z.infer<typeof AccountIdSchema>;
export type TopicId = z.infer<typeof TopicIdSchema>;
export type DeviceId = z.infer<typeof DeviceIdSchema>;
export type DevicePk = z.infer<typeof DevicePkSchema>;
export type BlobId = z.infer<typeof BlobIdSchema>;
export type Sha256B64Url = z.infer<typeof Sha256B64UrlSchema>;
export type BlobPurpose = z.infer<typeof BlobPurposeSchema>;
export type ConsensusTimestamp = z.infer<typeof ConsensusTimestampSchema>;
