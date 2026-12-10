export { ProtocolError } from "./errors.js";

export type {
  Network,
  AccountId,
  TopicId,
  Bytes,
  DeviceId,
  DeviceRef,
  VerifiedDevice,
  DirectoryResolver,
  LedgerMessage,
  Envelope,
  AccountKeyType,
  BindingInput,
  RevocationInput,
  KeyBindingBody,
  WalletKeyRevokeBody,
  DeviceKeyRevokeBody,
  KeyRevokeBody,
  WelcomeBody,
  AppMessage,
  OffchainPointer,
  OffchainKind,
} from "./types.js";

export {
  EnvelopeKind,
  BlobPurpose,
  ENVELOPE_VERSION,
  FLAG_OFFCHAIN_BODY,
  MAX_GROUP_ACCOUNTS,
  MAX_DEVICES_PER_ACCOUNT,
  MAX_LEAVES,
  MAX_BLOB_BODY,
  MAX_BLOB_MLS,
  MAX_BLOB_ATTACHMENT,
  CHUNK_SIZE,
  MAX_CHUNKS,
  MAX_ENVELOPE_BYTES,
  MAX_INLINE_BODY_BYTES,
  DEVICE_REVOKE_DOMAIN,
} from "./types.js";

export { encodeBase64Url, decodeBase64Url, decodeSignatureBase64Url } from "./b64url.js";
export { deriveDeviceId } from "./device-id.js";
export { isEnvelopeKind, isOffchainKind } from "./kind.js";
export {
  encodeOffchainPointer,
  decodeOffchainPointer,
  maxOffchainBlobSize,
  verifyOffchainBlob,
} from "./offchain.js";
export { isValidLedgerSpan } from "./ledger.js";
export { encodeEnvelope, decodeEnvelope } from "./envelope.js";
export {
  buildBindingText,
  parseBindingText,
  buildRevocationText,
  parseRevocationText,
  deviceRevokeSigningBytes,
} from "./binding-text.js";
export {
  encodeKeyBindingBody,
  decodeKeyBindingBody,
  encodeKeyRevokeBody,
  decodeKeyRevokeBody,
} from "./key-body.js";
export { encodeWelcomeBody, decodeWelcomeBody } from "./welcome.js";
export {
  RATCHET_TREE_REFERENCE_BYTES,
  classifyRatchetTree,
  encodeRatchetTreeReference,
  type RatchetTreeField,
} from "./ratchet-tree.js";
