/**
 * Frozen protocol surface from SPEC §11.3 (protocol section only).
 * Ledger-side interfaces (WalletSession, MirrorReader, HederaSubmitter,
 * verifyWalletSignature) and FakeLedger belong to Chain and are not defined here.
 */

export type Network = "mainnet" | "testnet" | "previewnet";

/** Hedera account `shard.realm.num`, e.g. `0.0.12345`. Not the CAIP form. */
export type AccountId = string;

/** Hedera topic `shard.realm.num`, e.g. `0.0.67890`. */
export type TopicId = string;

export type Bytes = Uint8Array;

/** First 16 lowercase hex chars of SHA-256(device signing key raw 32 bytes). §4.3 B1. */
export type DeviceId = string;

export interface DeviceRef {
  network: Network;
  account: AccountId;
  deviceId: DeviceId;
}

/** A device the directory reports as active at a sequence. */
export interface VerifiedDevice {
  network: Network;
  account: AccountId;
  deviceId: DeviceId;
  signaturePublicKey: Bytes;
}

/**
 * Directory lookup used by every binding check. `asOf` is the directory
 * sequence the check is performed at. Later revocations are not visible yet.
 */
export interface DirectoryResolver {
  activeDevices(account: AccountId, asOf: number): Promise<VerifiedDevice[]>;
}

/**
 * Chunk-reassembled HCS message. Gap checks use raw topic sequence numbers,
 * not this span (§6.1, §7.3, v0.3.2). Other messages' chunks may sit inside
 * `[firstSeq, lastSeq]`, so `lastSeq - firstSeq + 1` is not the chunk count.
 * `messageId` is `lastSeq` and is not a separate field.
 */
export interface LedgerMessage {
  topicId: TopicId;
  /** Safe integer. This message's first chunk. Other messages may follow before `lastSeq`. */
  firstSeq: number;
  /** Safe integer. This message's last chunk. `messageId` = this value. */
  lastSeq: number;
  /** Consensus timestamp of the last chunk, `"seconds.nanos"`. */
  consensusTimestamp: string;
  /** Reassembled envelope bytes. */
  payload: Bytes;
  payerAccountId?: AccountId;
}

export const EnvelopeKind = {
  MLS_APP: 0x01,
  MLS_COMMIT: 0x02,
  MLS_WELCOME: 0x03,
  KEY_BINDING: 0x10,
  KEY_REVOKE: 0x11,
} as const;

export type EnvelopeKind = (typeof EnvelopeKind)[keyof typeof EnvelopeKind];

/** Kinds that may set OFFCHAIN_BODY. KEY_BINDING and KEY_REVOKE are inline-only. */
export type OffchainKind =
  typeof EnvelopeKind.MLS_APP | typeof EnvelopeKind.MLS_COMMIT | typeof EnvelopeKind.MLS_WELCOME;

/** Wire byte `ver` is `0x01`. The field is the integer 1. */
export const ENVELOPE_VERSION = 1 as const;

/** `flags` bit 0. The spec also writes `flags.OFFCHAIN_BODY = 1`. */
export const FLAG_OFFCHAIN_BODY = 0x01;

export interface Envelope {
  ver: typeof ENVELOPE_VERSION;
  kind: EnvelopeKind;
  offchain: boolean;
  body: Bytes;
}

export const MAX_GROUP_ACCOUNTS = 500;
export const MAX_DEVICES_PER_ACCOUNT = 5;
export const MAX_LEAVES = 2500;

/** Message-body overflow (`purpose: "body"`). */
export const MAX_BLOB_BODY = 256 * 1024;

/** MLS control blobs: commits, Welcomes, ratchet trees, proposals (`purpose: "mls"`). */
export const MAX_BLOB_MLS = 8 * 1024 * 1024;

/** Attachment ciphertext (`purpose: "attachment"`). */
export const MAX_BLOB_ATTACHMENT = 8 * 1024 * 1024;

/** 6 chunks × 1024 bytes. Inline envelopes and off-chain pointer envelopes must fit. §6.1. */
export const CHUNK_SIZE = 1024;
export const MAX_CHUNKS = 6;
export const MAX_ENVELOPE_BYTES = MAX_CHUNKS * CHUNK_SIZE;

/** Inline body after the 4-byte header. Also the cap for KEY_BINDING and KEY_REVOKE. */
export const MAX_INLINE_BODY_BYTES = MAX_ENVELOPE_BYTES - 4;

export const BlobPurpose = {
  body: "body",
  mls: "mls",
  attachment: "attachment",
} as const;

export type BlobPurpose = (typeof BlobPurpose)[keyof typeof BlobPurpose];

/** `kt` on KEY_BINDING / wallet KEY_REVOKE. Not the mirror-node `_type` string. */
export type AccountKeyType = "ed25519" | "ecdsa";

export interface BindingInput {
  network: Network;
  account: AccountId;
  deviceId: DeviceId;
  /** 64 lowercase hex chars: 32-byte Ed25519 public key. */
  deviceSigningKeyHex: string;
  inboxTopic: TopicId;
  dirTopic: TopicId;
  /** `YYYY-MM-DDTHH:MM:SSZ`. */
  issuedAt: string;
  expiresAt: string;
  /** 32 lowercase hex chars (16 bytes), matching the §4.3 example length. */
  nonce: string;
}

export interface RevocationInput {
  network: Network;
  account: AccountId;
  deviceId: DeviceId;
  deviceSigningKeyHex: string;
  dirTopic: TopicId;
  issuedAt: string;
  nonce: string;
}

export interface KeyBindingBody {
  v: 1;
  kt: AccountKeyType;
  text: string;
  /** Unpadded base64url. Wallet signatures reject even-length hex-alphabet strings. */
  sig: string;
}

export interface WalletKeyRevokeBody {
  v: 1;
  by: "wallet";
  kt: AccountKeyType;
  text: string;
  sig: string;
}

export interface DeviceKeyRevokeBody {
  v: 1;
  by: "device";
  /** 16 lowercase hex chars. The device that signed, not necessarily the revoked device. */
  signerDeviceId: DeviceId;
  text: string;
  /** Unpadded base64url of a 64-byte Ed25519 signature. */
  sig: string;
}

export type KeyRevokeBody = WalletKeyRevokeBody | DeviceKeyRevokeBody;

/** Domain separator for a device-signed KEY_REVOKE. Sig is over these bytes plus the revocation text. §6.1. */
export const DEVICE_REVOKE_DOMAIN = "gram/revoke/v1\n";

export interface WelcomeBody {
  topicId: TopicId;
  /** Opaque MLSMessage(Welcome) bytes. Not parsed here. */
  welcome: Bytes;
  /**
   * Either an inline TLS ratchet tree or the exact 59-byte by-reference form
   * from spec v0.3.3, never both. {@link classifyRatchetTree} tells them apart.
   * A reference whose `size` is over 8 MB is `invalid` and the caller rejects it.
   */
  ratchetTree: Bytes;
}

/**
 * Public `AppMessage` shape. The `ctl` `op` is a string because that list is
 * not frozen (spec v0.3.4). The codec is not part of this package's build.
 */
export type AppMessage =
  | { v: 1; t: "text"; id: string; body: string; re: string | null }
  | { v: 1; t: "edit"; id: string; target: string; body: string }
  | { v: 1; t: "delete"; id: string; target: string }
  | { v: 1; t: "react"; id: string; target: string; emoji: string }
  | {
      v: 1;
      t: "attach";
      id: string;
      blob: string;
      key: string;
      nonce: string;
      ct_sha256: string;
      size: number;
      mime: string;
      name: string;
      caption?: string;
    }
  | { v: 1; t: "ctl"; id: string; op: string };

export interface OffchainPointer {
  /** Raw 32-byte SHA-256 of the blob. Not base64. */
  sha256: Bytes;
  /** Declared blob length in bytes. */
  size: number;
  blobId: string;
}
