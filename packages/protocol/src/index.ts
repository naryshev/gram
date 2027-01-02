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
export {
  HISTORY_BACKUP_HEADER,
  HISTORY_BACKUP_PREFIX,
  WALLET_SIGN_MAX_BYTES,
  isWalletSignText,
} from "./sign-headers.js";
export {
  WALLET_SIGNIN_HEADER,
  WALLET_SIGNIN_VERSION_LINE,
  WALLET_SIGNIN_DISCLAIMER,
  WALLET_SIGNIN_REVOKE_DISCLAIMER,
  WALLET_SIGNIN_AUTH_TTL_MS,
  WALLET_SIGNIN_BINDING_LIFETIME_MS,
  DEVICE_LOGIN_PROOF_PREFIX,
  buildWalletSigninMessage,
  parseWalletSigninMessage,
  isPrintableAsciiWithLf,
  isoSeconds,
  deviceIdForPubKey,
  signingKeyHex,
  isUsableEd25519Key,
  type WalletSigninMessageFields,
} from "./wallet-signin-message.js";
export {
  EMBED_NS,
  EMBED_VERSION,
  EMBED_MAX_BYTES,
  EMBED_APP_ORIGIN,
  EMBED_DAPP_ID,
  EMBED_PEER,
  EMBED_CONTEXT_KIND,
  EMBED_THEMES,
  EMBED_ERROR_CODES,
  EMBED_HOST_HIDDEN_ERRORS,
  EMBED_PRE_CONSENT_EVENTS,
  isEmbedDappId,
  isEmbedPeer,
  isPrintableAscii,
  stripControlChars,
  unverifiedContextLabel,
  embedMessageBytes,
  parseHostMessage,
  parseWidgetEvent,
  hostMayReceive,
  encodeHostMessage,
  encodeWidgetEvent,
  type EmbedTheme,
  type EmbedErrorCode,
  type EmbedContext,
  type HostMessage,
  type WidgetEvent,
} from "./embed-messages.js";
export {
  MANAGE_DEVICES_HEADER,
  DEVICE_RESET_HEADER,
  buildManageDevicesListText,
  parseManageDevicesListText,
  buildDeviceResetText,
  parseDeviceResetText,
  type ManageDevicesListFields,
  type DeviceResetFields,
} from "./device-manage-text.js";
