import {
  EnvelopeKind,
  decodeBase64Url,
  decodeEnvelope,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
  deviceRevokeSigningBytes,
  buildRevocationText,
  parseBindingText,
  type AccountId,
  type LedgerMessage,
} from "@gram/protocol";
import {
  exportWrappedState,
  importWrappedState,
  type DeviceMaterial,
  type KeyStore,
} from "@gram/crypto";
import {
  ApiError,
  FRIEND_REQUEST_INTRO_MAX,
  type DirectoryResponse,
  type FriendRequest,
  type FriendRequestsCreateResponse,
  type FriendRequestsDeclineResponse,
  type FriendRequestsListResponse,
  type PendingDmOutgoing,
  type Server as ApiServer,
  type WsConversationDetachedEvent,
  type ServerAvatarResponse,
} from "@gram/api-client";
import type { ClientState } from "ts-mls";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletSession } from "../adapters/interfaces.js";
import {
  signWalletBindingTemplate,
  signWalletDeviceReset,
  signWalletManageDevices,
  signWalletRevocation,
} from "./wallet-sign.js";
import { parseAccountId } from "./account.js";
import {
  clampPendingSentAt,
  decodeAppMessage,
  encodeAttachMessage,
  encodeDeleteMessage,
  encodeEditMessage,
  encodePaymentMessage,
  encodeTextMessage,
} from "./app-message.js";
import {
  applyDeleteToBubbles,
  applyEditToBubbles,
  bufferPendingControl,
  drainPendingControls,
  acceptPayloadMessageId,
} from "./message-control.js";
import {
  messageKey,
  persistMessageUx,
  purgeDeletedBubble,
  sentAtFromBubble,
} from "./message-ux.js";
import { clearAccountKeystore, clearAccountLocalData, clearAccountPendingDmKey, markAccountNeedsResign } from "./multi-account.js";
import {
  assertAttachmentPlaintextSize,
  attachmentDescriptor,
  decryptAttachmentBytes,
  encryptAttachmentBytes,
  type AttachDesc,
} from "./attachments.js";
import {
  createApiBlobStore,
  createHttpBlobStore,
  createUnconfiguredBlobStore,
  type BlobStore,
} from "../adapters/blob-store.js";
import {
  blobStoreEndpoint,
  DEVICE_LIMIT_NOTICE,
  directoryTopicId,
  gramApiUrl,
  MISSING_API_NOTICE,
  MISSING_BLOB_STORE_NOTICE,
} from "./config.js";
import {
  activeBindingsForAccount,
  deviceRows,
  readServerDeviceLabel,
  type DeviceRow,
} from "./devices.js";
import { groupAvatarHash } from "./group-avatar.js";
import {
  isGroupAdmin,
  isValidGroupAvatarDataUrl,
  persistGroupSettings,
  readGroupSettings,
  replaceGroupSettingsAvatar,
  replaceGroupSettingsName,
} from "./group-settings.js";
import {
  addPendingFlushedMarker,
  enqueuePendingDmMessage,
  loadPendingDmQueue,
  pendingDmFlushLockName,
  pendingMessageToBubble,
  readPendingFlushedMarkers,
  readPendingUpsertFailures,
  removePendingDmMessages,
  removePendingFlushedMarker,
  setPendingUpsertFailure,
  withCrossTabLock,
  type PendingDmQueueMap,
  type QueuedPendingMessage,
} from "./pending-dms.js";
import {
  clearOutgoingPendingForPeer,
  markPeerNotOnGram,
  recordOutgoingPendingMessage,
  setLocalPendingQueueSnapshot,
  setPendingDmsAccount,
  setPendingQueueLocked,
  setServerPendingDmsSnapshot,
  getPendingDmsSnapshot,
  removeIncomingPending,
} from "./pending-dms-store.js";
import {
  addPendingGroupMember,
  clearPendingGroupForAccount,
  markPendingGroupMemberSynced,
  readAllPendingGroupMembers,
  readPendingGroupMembers,
  reconcileLocalPendingGroupMembers,
  removePendingGroupMember,
  type PendingGroupMember,
} from "./group-pending.js";
import {
  assembleGroupPhoto,
  encodeGroupPhotoParts,
  isGroupPhotoBody,
  parseGroupPhotoPart,
  type GroupPhotoPart,
} from "./group-photo-sync.js";
import {
  canAddMembers,
  fallbackGroupName,
  GROUP_CAP_MESSAGE,
  isPlaceholderGroupName,
  newConversationId,
  parseMemberAccounts,
  type GroupRecord,
} from "./groups.js";
import {
  createGroupInviteRecord,
  GROUP_INVITE_TTL_MS,
  isInviteExpired,
  redeemGroupInviteRecord,
} from "./group-invites.js";
import {
  addChannelRecord,
  approvePendingMember,
  createInviteRecord,
  createServerRecord,
  deleteServerRecord,
  getServer,
  inviteUrl,
  isServerAdmin,
  listInvites,
  listServers,
  lookupInvite,
  migrateLegacyServersForAccount,
  purgeLegacyServerKeys,
  replaceServers,
  redeemInviteRecord,
  saveInvites,
  setActiveServerAccount,
  upsertServer,
  type InviteRecord,
  type ServerRecord,
} from "./servers.js";
import {
  applyDirectoryMessage,
  latestBinding,
  applyDirectorySnapshot,
  verifyDeviceRevocation,
  verifyResetPreviousDevice,
  type VerifiedBinding,
} from "./directory.js";
import {
  EMPTY_FRIEND_REQUESTS,
  friendAccountFromRequest,
  unbookmarkFriend,
} from "./friends.js";
import { formatTinybars } from "./hbar.js";
import {
  createDevice,
  DeviceLoadError,
  devicePkB64,
  loadDevice,
  readDeviceRecord,
  saveDevice,
  type StoredDevice,
} from "./device-keys.js";
import {
  clearDeviceLoadFailedOnly,
  getUnverifiedDeviceRevocation,
  isDeviceLoadFailed,
  setDeviceLoadFailed,
  setUnverifiedDeviceRevocation,
} from "./device-load-status.js";
import {
  rememberedLocalDevice,
  rememberLocalDevice,
  sameDeviceBytes,
} from "./device-sync.js";
import { verifyWalletSignature } from "./wallet-verify.js";
import { buildFrozenHbarTransfer, receiptPredatesThread } from "./hcs.js";
import {
  PAYMENT_CONFIRM_BACKGROUND_MS,
  PAYMENT_CONFIRM_TIMEOUT_MS,
  pollPaymentConfirmation,
  watchPaymentResume,
} from "./payment-confirm.js";
import { classifyPaymentFailure, definitiveWalletRejectCode, PAYMENT_TIMEOUT_MESSAGE, paymentOutcomeOf, withPaymentOutcome } from "./payment-errors.js";
import {
  hashscanTransactionUrl,
  parsePaymentAccount,
  parsePaymentTransactionId,
  parseTinybarsAmount,
  PAYMENT_RECENT_TRANSFER_LOOKBACK_MS,
  PAYMENT_RESEND_CONFIRM,
  paymentMayHaveExpired,
  paymentOrphanMayHaveFailed,
  paymentValidStartMs,
  PAYMENT_ORPHAN_UNCERTAIN_MESSAGE,
  PAYMENT_UNCERTAIN_RETENTION_MS,
  paymentUncertainConfirmMessage,
  PAYMENT_RECENT_CHECK_FAILED_MESSAGE,
  paymentResendConfirmMessage,
  paymentTransactionIdsEqual,
  sameThreadKeepsConfirmed,
  type PaymentUiStatus,
} from "./payment-ids.js";
import {
  getPendingPayment,
  confirmedPaymentConversation,
  hasConfirmedPayment,
  listOpenPendingPayments,
  listResumablePendingPayments,
  listPendingPayments,
  markPaymentConfirmed,
  markPaymentPosted,
  persistPendingPayment,
  saveReplacementPayment,
  updatePendingPayment,
  listRecentPayments,
  rememberRecentPayment,
  clearUncertainPayment,
  clearUnresolvedOverflow,
  listUncertainPayments,
  consumePaymentConfirmGeneration,
  overflowPaymentAmount,
  paymentConfirmGeneration,
  peerHasUnresolvedOverflow,
  rememberUncertainPayment,
} from "./payment-pending.js";
import { verifyPaymentClaim } from "./payment-verify.js";
import { withPaymentSendLock } from "./payment-lock.js";
import { indexedDbKeyStore, type DeviceKeyStore } from "./keystore-idb.js";
import { createMirrorClient, paymentRedemptionKey, type MirrorClient } from "./mirror.js";
import {
  MlsPolicyError,
  accountsFromState,
  accountsFromWelcomeBody,
  createMlsEngine,
  decodeKeyPackageBytes,
  devicesInState,
  frameWelcomeForTopic,
  leafIndicesForDevices,
  peekPrivateMessageEpoch,
  peerAccountFromState,
  policyAdminsFromState,
  sameGroupId,
  type CommitPolicy,
  type MlsEngine,
  type MlsMembershipChange,
} from "./mls-chat.js";
import type { ConversationAvatarResponse, ConversationSummary } from "@gram/api-client";
import {
  apiErrorMessage,
  createGramApiSession,
  isJwtExpired,
  StaleAuthError,
  type GramApiSession,
} from "./api-session.js";
import { createTopicSync, type TopicSync } from "./ws-sync.js";
import { TYPING_SETTINGS_EVENT, TypingIndicators } from "./typing.js";
import { markStartupEnd, markStartupStart } from "./startup-timing.js";
import { installationId, INSTALLATION_HEADER } from "./installation.js";
import { enqueuePendingRevoke, pendingRevokesFor, removePendingRevoke } from "./pending-revokes.js";
import { readStoredTokens } from "./api-session.js";
import { applyReceiptEvent, clearReceiptsStore, dropTopicReceipts, setConversationReceipts } from "./read-receipts.js";
import { readGramSettings, writeGramSettings } from "./gram-settings.js";
import {
  applyServerChatState,
  chatStateSynced,
  CHAT_STATE_EVENT,
  dropClearedBubbles,
  localSettingsUpload,
  localThreadUploads,
  markChatStateSynced,
} from "./chat-state-sync.js";
import type { ChatStateResponse, ChatThreadStatePatch, ClientSettings } from "@gram/api-client";
import {
  CHAT_CLEAR_RESTORED_EVENT,
  chatStateBackoffDelay,
  clearPendingClears,
  deletePendingClear,
  getPendingClear,
  parseRetryAfter,
  setPendingClear,
  type ChatClearRestore,
} from "./chat-state-retry.js";
import { acknowledgeRead } from "./read-sync.js";
import { mergeChatBubbles } from "./bubbles.js";
import { readThreadPrefs, updateThreadPrefs, writeThreadPrefs } from "./thread-prefs.js";


export interface MessageReaction {
  emoji: string;
  accounts: AccountId[];
}

export interface SystemEventMeta {
  kind: string;
  actor: AccountId;
  text: string;
}

export interface MessageEditRevision {
  rev: number;
  text: string;
  editedAt: string;
  consensusTimestamp?: string;
}

export interface ChatBubble {
  from: AccountId;
  text?: string;
  amount?: string;
  tinybars?: string;
  transactionId?: string;
  paymentFrom?: AccountId;
  paymentTo?: AccountId;
  paymentNetwork?: "mainnet";
  paymentStatus?: PaymentUiStatus;
  paymentRetryable?: boolean;
  paymentError?: string;
  paymentAdvisory?: string;
  hashscanUrl?: string;
  consensusTimestamp?: string;
  attachment?: AttachDesc;
  id?: string;
  sentAt?: string;
  editedAt?: string;
  editRev?: number;
  editHistory?: MessageEditRevision[];
  deleted?: boolean;
  deletedAt?: string;
  deletedBy?: AccountId;
  deletedScope?: "everyone" | "me";
  reactions?: MessageReaction[];
  systemEvent?: SystemEventMeta;
  pending?: boolean;
  /** Pending message whose server metadata upsert failed; UI offers retry. */
  queueFailed?: boolean;
  /** Optimistic outgoing message not yet submitted. */
  sending?: boolean;
  /** Optimistic outgoing message that failed to send; UI offers tap to retry. */
  sendFailed?: boolean;
  /** Optimistic outgoing message waiting on wallet approval (device link). */
  waitingWallet?: boolean;
  /** Relay topic sequence & topicId for monotonic receipt matching (PR #70). */
  sequence?: number;
  topicId?: string;
  /** Delivery/read receipt status (PR #70). */
  delivered?: boolean;
  seenBy?: AccountId[];
}

export interface AddGroupMembersOptions {
  /**
   * When a verified member has no KeyPackage on any active device, record a pending
   * invite instead of failing. The MLS add is completed automatically later.
   */
  allowPending?: boolean;
}

export interface WalletLookup {
  accountId: string;
  found: boolean;
  tinybars: bigint | null;
  hbar: string | null;
  keyType: string | null;
  gramDeviceActive: boolean;
  inboxTopic: string | null;
  status: string;
}

export interface ThreadActivity {
  messageCount: number;
  lastMessageAt: string | null;
}

export interface EnsureReadyOptions {
  /**
   * When false (passive Refresh), never open an interactive wallet signMessage prompt
   * to link this device. If linking is still required, mark it pending and continue
   * restoring local chats instead of waiting on HashPack.
   */
  interactiveDeviceLink?: boolean;
  /**
   * True only when an explicit user action (Connect wallet / Settings log in) started
   * this ensureReady. Background restore and mount effects leave it unset, so a
   * rejected or failed HashPack device-link signature is not re-prompted by them.
   */
  explicitDeviceLink?: boolean;
}

export const CONNECTION_INTERRUPTED_MESSAGE =
  "Connection interrupted while returning from your wallet. Tap Refresh or try again.";

export const DEVICE_LINK_REFRESH_NOTICE = "Tap to link this device in HashPack";

/** iOS Safari reports a dropped fetch as TypeError "Load failed". */
export function isTransientNetworkError(cause: unknown): boolean {
  if (cause instanceof ApiError) return false;
  // Only fetch/network failures. Programming TypeErrors ("Cannot read properties of
  // undefined") must not be treated as transient network errors.
  return (
    cause instanceof Error &&
    /load failed|failed to fetch|networkerror|network request failed/i.test(cause.message)
  );
}

export interface ChatServiceOptions {
  apiUrl?: string | null;
  fetch?: typeof fetch;
}

export class RevokedDeviceError extends Error {
  readonly code = "REVOKED_DEVICE";
  constructor() {
    super("This device was revoked by a signed directory message.");
    this.name = "RevokedDeviceError";
  }
}

export const UNVERIFIED_REVOCATION_MESSAGE =
  "The server reports this device as revoked, but Gram couldn't verify a signed revocation. Your device keys were kept. Reset this device with your wallet to link a new one.";

export interface DeviceResetChoice {
  deviceId: string;
  label: string | null;
  linkedAt?: string | null;
  lastSeen?: string | null;
  sameInstallation?: boolean;
  inboxTopic?: string | null;
}

export interface ChatService {
  /** Active devices to choose from when an unreadable device can't be matched to its old binding. */
  deviceResetChoices?(session: WalletSession): Promise<DeviceResetChoice[]>;
  /** Explicit, user-confirmed recovery for a device record that cannot be loaded. */
  resetDevice?(
    session: WalletSession,
    options: { confirmed: true; isCurrent?: () => boolean; /** null registers without revoking any device. */ previousDeviceId?: string | null },
  ): Promise<void>;
  ensureReady(session: WalletSession, options?: EnsureReadyOptions): Promise<void>;
  /** True when this browser's device still needs an interactive wallet signature to link. */
  deviceLinkPending?(): boolean;
  openSelf(): Promise<{ topicId: string | null; status: string }>;
  openPeer(peer: AccountId): Promise<{ topicId: string | null; status: string }>;
  lookupWallet(raw: string): Promise<WalletLookup>;
  loadThread(peer: AccountId, options?: EnsureReadyOptions): Promise<ChatBubble[]>;
  sendText(peer: AccountId, text: string, id?: string): Promise<ChatBubble | void>;
  editMessage?(threadKey: string, target: ChatBubble, newText: string): Promise<ChatBubble>;
  deleteMessageForEveryone?(threadKey: string, target: ChatBubble): Promise<ChatBubble>;
  deleteMessageForMe?(threadKey: string, target: ChatBubble): ChatBubble;
  sendPendingDm?(peer: AccountId, text: string): Promise<ChatBubble>;
  syncPendingDms?(): Promise<void>;
  retryPendingDmQueue?(peer: AccountId): Promise<void>;
  dismissIncomingPendingDm?(sender: AccountId): Promise<void>;
  hasActiveDm?(peer: AccountId): boolean;
  hasKnownDm?(peer: AccountId): boolean;
  ensureDmMls?(peer: AccountId): Promise<boolean>;
  hasUndecryptableMessages?(threadKey: string): boolean;
  /** True when a text message to `peer` can be encrypted and submitted right now. */
  isThreadReady?(peer: AccountId): boolean;
  /** Resolves when the chat service finished startup (or failed); never rejects. */
  whenReady?(): Promise<void>;
  sendHbar(
    peer: AccountId,
    tinybars: bigint,
    options?: { confirmResend?: boolean; confirmToken?: string },
  ): Promise<{ transactionId: string; tinybars: bigint; status?: PaymentUiStatus; bubble?: ChatBubble }>;
  announcePayment(peer: AccountId, transactionId: string, tinybars: bigint): Promise<void>;
  resumePendingPayments?(): Promise<void>;
  retryPayment?(
    peer: AccountId,
    transactionId: string,
    options?: { confirmResend?: boolean; confirmToken?: string },
  ): Promise<ChatBubble>;
  dismissPayment?(peer: AccountId, transactionId: string): ChatBubble | null;
  pollInbox(options?: EnsureReadyOptions): Promise<AccountId[]>;
  listDevices(): Promise<DeviceRow[]>;
  currentDeviceId(): string | null;
  revokeDevice(deviceId: string): Promise<void>;
  /** List active devices using a wallet signature when the 5-device cap blocks linking. */
  listDevicesWithWallet?(
    wallet: WalletSession,
  ): Promise<Array<{ deviceId: string; name: string; linkedAt: string; lastSeen: string }>>;
  /** Revoke a device using a wallet-signed nonce challenge (fallback / cap screen). */
  revokeDeviceWithWallet?(wallet: WalletSession, deviceId: string): Promise<void>;
  /** Fetch member receipt watermarks for a conversation (GET /v1/conversations/:id/receipts). */
  loadReceipts?(conversationId: string): Promise<void>;
  /** Acknowledge delivered/seen sequence watermarks (honors sendReadReceipts setting). */
  ackReceipts?(conversationId: string, body: { deliveredSeq?: number; seenSeq?: number }): Promise<void>;
  /** Account-wide read-receipts setting (GET /v1/me/settings/read-receipts). */
  getReadReceiptsSetting?(): Promise<boolean>;
  /** Update the account-wide read-receipts setting (PATCH /v1/me/settings/read-receipts). */
  setReadReceiptsSetting?(readReceipts: boolean): Promise<boolean>;
  /**
   * Strict read of the account-wide read-receipts setting: rejects when the GET fails
   * (unlike getReadReceiptsSetting, which falls back to the local cache).
   */
  loadReadReceiptsSetting?(): Promise<boolean>;
  /**
   * Typing-indicators setting (GET /v1/me/settings/typing-indicators).
   * Resolves null when the endpoint is unavailable (non-2xx, signed out, offline).
   */
  getTypingIndicatorsSetting?(): Promise<boolean | null>;
  /** Update the typing-indicators setting (PATCH /v1/me/settings/typing-indicators). */
  setTypingIndicatorsSetting?(typingIndicators: boolean): Promise<boolean>;
  /** Ephemeral typing indicators for the current realtime session. */
  getTypingIndicators?(): TypingIndicators | null;
  subscribeTypingSession?(listener: () => void): () => void;
  listGroups(): GroupRecord[];
  createGroup(name: string, members: string[]): Promise<GroupRecord>;
  renameGroup?(groupId: string, name: string): Promise<GroupRecord>;
  addGroupMembers(
    groupId: string,
    members: string[],
    options?: AddGroupMembersOptions,
  ): Promise<GroupRecord>;
  /** Accounts invited to the group that join automatically once they publish a KeyPackage. */
  listPendingGroupMembers?(groupId: string): AccountId[];
  cancelPendingGroupMember?(groupId: string, account: string): void;
  /** Retry pending invites now (also runs on poll, refresh and realtime updates). */
  retryPendingGroupMembers?(): Promise<void>;
  /**
   * Persist a group photo (or removal) locally and send it to the other members as
   * encrypted group messages, the same way group messages reach them.
   */
  setGroupPhoto?(groupId: string, photo: string | null): Promise<void>;
  removeGroupMember(groupId: string, account: string): Promise<GroupRecord>;
  leaveGroup(groupId: string): Promise<void>;
  loadGroupThread(groupId: string, options?: EnsureReadyOptions): Promise<ChatBubble[]>;
  sendGroupText(groupId: string, text: string, id?: string): Promise<ChatBubble | void>;
  sendAttachment(
    target: { kind: "dm"; peer: AccountId } | { kind: "group"; groupId: string },
    file: File,
    onProgress?: (ratio: number) => void,
  ): Promise<ChatBubble>;
  downloadAttachment(desc: AttachDesc, onProgress?: (ratio: number) => void): Promise<Uint8Array>;
  blobStoreConfigured(): boolean;
  apiConfigured(): boolean;
  relayNotice(): string | null;
  listServers(): ServerRecord[];
  onCommunities?(listener: (communities: ServerRecord[]) => void): () => void;
  refreshCommunities?(): Promise<ServerRecord[]>;
  createCommunity?(input: {
    name: string;
    description?: string;
    icon?: string | null;
    avatar?: string | null;
  }): Promise<ServerRecord>;
  updateCommunity?(
    serverId: string,
    patch: {
      name?: string;
      description?: string;
      icon?: string | null;
      avatar?: string | null;
    },
  ): Promise<ServerRecord>;
  deleteCommunity?(serverId: string): Promise<void>;
  leaveCommunity?(serverId: string): Promise<void>;
  createCommunityGroup?(
    serverId: string,
    name: string,
    avatar?: string | null,
  ): Promise<GroupRecord>;
  attachGroupToCommunity?(serverId: string, groupId: string): Promise<void>;
  detachGroupFromCommunity?(serverId: string, groupId: string): Promise<void>;
  joinCommunityGroup?(
    serverId: string,
    groupId: string,
  ): Promise<{ status: "member" | "pending" }>;
  createServer(name: string): Promise<ServerRecord>;
  createChannel(serverId: string, name: string): Promise<ServerRecord>;
  createInvite(
    serverId: string,
    options?: { targetConversationId?: string },
  ): Promise<{ invite: InviteRecord; url: string }>;
  revokeInvite?(serverId: string, code: string): Promise<void>;
  createGroupInvite(groupId: string): Promise<{ invite: InviteRecord; url: string }>;
  lookupInvite(code: string): InviteRecord | null;
  lookupInviteRemote(code: string): Promise<InviteRecord | null>;
  redeemInvite(code: string): Promise<{
    status: "pending" | "member" | "unknown" | "expired" | "invalid";
    server: ServerRecord | null;
    groupId?: string | null;
  }>;
  approvePending(serverId: string, account: string): Promise<ServerRecord>;
  getFriendRequests(): FriendRequestsListResponse;
  onFriendRequests(listener: (state: FriendRequestsListResponse) => void): () => void;
  listFriendRequests(): Promise<FriendRequestsListResponse>;
  refreshFriendRequests(options?: EnsureReadyOptions): Promise<FriendRequestsListResponse>;
  sendFriendRequest(
    account: AccountId,
    introMessage?: string | null,
  ): Promise<FriendRequestsCreateResponse>;
  acceptFriendRequest(id: string): Promise<{
    request: FriendRequest;
    conversationId: string;
    peer: AccountId;
    topicId: string | null;
    status: string;
  }>;
  declineFriendRequest(id: string): Promise<FriendRequestsDeclineResponse>;
  removeFriend(account: AccountId): Promise<void>;
  disconnect(): void;
  /** Detach the active account without revoking its stored tokens (for account switching). */
  detachAccount?(): void;
  currentAccountId?(): string | null;
  /** Sign out a single account, revoking its tokens and clearing only its local caches. */
  /** Signs out one account and removes its local data, including its keystore entries. */
  signOutAccount?(accountId: AccountId): Promise<void>;
  onRealtime(listener: () => void): () => void;
  /** Push one chat-list change (delete, clear, read/unread, mute) to this account's other devices. */
  syncThreadState?(threadKey: string, patch: ChatThreadStatePatch): Promise<boolean | void>;
  /** Push allow-listed Settings values to this account's other devices. */
  syncClientSettings?(patch: ClientSettings): Promise<void>;
  /** Highest sequence currently known for a chat, used as the "Clear chat" cutoff. */
  threadHeadSeq?(threadKey: string): number;
  syncChatState?(): Promise<void>;
  prepareClearChat?(threadKey: string, visible: ChatBubble[]): void;
  onGroups(listener: (groups: GroupRecord[]) => void): () => void;
  /**
   * Saved DM peers (from this account's local THREAD_KEY) so the chat list can show
   * cached conversations before device link / auth / network finish.
   */
  onThreadPeers(listener: (peers: AccountId[]) => void): () => void;
  onThreadActivity?(listener: (activity: Record<string, ThreadActivity>) => void): () => void;
  getThreadActivity?(): Record<string, ThreadActivity>;
  /**
   * Locally cached decrypted history (DM peers and `group:<id>` keys) for the active
   * account, so messages from before a reload can be shown again.
   */
  cachedThreadBubbles(): Record<string, ChatBubble[]>;
  refreshAll(): Promise<void>;
  watchedTopics(): string[];
  /** True when a future-epoch sequence gap is stalling the thread while backfilling. */
  isThreadOutOfSync?(threadKey: string): boolean;
}

interface PendingCommitRecord {
  postedSeq: number;
  baseEpoch: bigint;
  createdAt: number;
  state: ClientState;
  commitEnvelope: Uint8Array;
  welcomePayload?: Uint8Array;
  inboxes: string[];
}

interface StoredPendingCommitMeta {
  postedSeq: number;
  baseEpoch: string;
  createdAt: number;
  commitB64: string;
  welcomeB64?: string;
  inboxes: string[];
}

interface ParkedRevocationCommit {
  epoch: string;
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
  payloadB64: string;
  missingDevices: string[];
}

interface ThreadState {
  topicId: string;
  mls: ClientState | null;
  cursor: number;
  startedAt: string;
  pendingCommit?: PendingCommitRecord | null;
}

interface LocalEnvelope {
  payload: string;
  consensusTimestamp: string;
  lastSeq: number;
}

const INBOX_KEY = "gram-inbox";
const THREAD_KEY = "gram-threads";
const CURSOR_KEY = "gram-cursors";
const THREAD_START_KEY = "gram-thread-starts";
const PAYMENT_KEY = "gram-payments";
const GROUP_KEY = "gram-groups";
const LOCAL_SELF_KEY = "gram-self-notes";
const SELF_BUBBLE_KEY = "gram-self-bubbles";
const BUBBLE_KEY = "gram-bubbles";
const UNDECRYPTABLE_KEY = "gram-undecryptable-threads";
const PENDING_COMMIT_KEY = "gram-pending-commits";
const PARKED_REVOCATION_KEY = "gram-parked-revocations";
const MAX_PARKED_REVOCATIONS_PER_TOPIC = 16;
const MAX_CACHED_BUBBLES = 500;
const DIR_TOPIC_KEY = "gram-dir-topic";

function nowConsensusTimestamp(): string {
  return `${Math.floor(Date.now() / 1000)}.000000000`;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

function accountStorageKey(key: string, accountId: string): string {
  return `${key}:${accountId}`;
}

const LEGACY_UNNAMESPACED_KEYS = [
  INBOX_KEY,
  THREAD_KEY,
  CURSOR_KEY,
  THREAD_START_KEY,
  PAYMENT_KEY,
  GROUP_KEY,
  LOCAL_SELF_KEY,
  SELF_BUBBLE_KEY,
  BUBBLE_KEY,
] as const;

function purgeLegacyUnnamespacedKeys(): void {
  for (const key of LEGACY_UNNAMESPACED_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors (private browsing / quota).
    }
  }
  purgeLegacyServerKeys();
}

function isAccountMember(members: readonly string[] | undefined, accountId: string): boolean {
  return Array.isArray(members) && members.includes(accountId);
}

/**
 * One-time migration of legacy un-namespaced localStorage keys into the active
 * account's namespace (only when the account's namespace is still empty), followed
 * by purging the legacy keys so no other account on the same browser can inherit them.
 */
function migrateLegacyKeysForAccount(accountId: string): void {
  // 1. Legacy payments map: Record<accountId, string[]>
  const rawLegacyPayments = localStorage.getItem(PAYMENT_KEY);
  if (rawLegacyPayments !== null) {
    const namespacedPayments = accountStorageKey(PAYMENT_KEY, accountId);
    if (localStorage.getItem(namespacedPayments) === null) {
      const legacyMap = readJson<Record<string, string[]>>(PAYMENT_KEY, {});
      if (legacyMap && typeof legacyMap === "object" && Array.isArray(legacyMap[accountId])) {
        writeJson(namespacedPayments, legacyMap[accountId]);
      }
    }
    try {
      localStorage.removeItem(PAYMENT_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  // 2. Legacy groups: only migrate records where this account is a member and not a phantom self-group.
  const rawLegacyGroups = localStorage.getItem(GROUP_KEY);
  if (rawLegacyGroups !== null) {
    const namespacedGroups = accountStorageKey(GROUP_KEY, accountId);
    if (localStorage.getItem(namespacedGroups) === null) {
      const legacyGroups = readJson<GroupRecord[]>(GROUP_KEY, []);
      if (Array.isArray(legacyGroups)) {
        const mine = legacyGroups.filter(
          (group) =>
            group &&
            isAccountMember(group.members, accountId),
        );
        if (mine.length > 0) writeJson(namespacedGroups, mine);
      }
    }
    try {
      localStorage.removeItem(GROUP_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  // 3. Legacy threads, cursors and thread-starts carry no account identifier, so they
  // are never copied into any account's namespace (server sync rebuilds DM mappings).
  for (const key of [THREAD_KEY, CURSOR_KEY, THREAD_START_KEY] as const) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors.
    }
  }

  // 4. Legacy inbox was a map { [accountId]: inboxTopic }. Copy only this account's
  // entry, as a bare topic id, and only when it is a valid 0.0.x topic id.
  const rawLegacyInbox = localStorage.getItem(INBOX_KEY);
  if (rawLegacyInbox !== null) {
    const namespacedInbox = accountStorageKey(INBOX_KEY, accountId);
    if (localStorage.getItem(namespacedInbox) === null) {
      const legacyInbox = readJson<Record<string, unknown>>(INBOX_KEY, {});
      const mine =
        legacyInbox && typeof legacyInbox === "object" && !Array.isArray(legacyInbox)
          ? legacyInbox[accountId]
          : undefined;
      if (typeof mine === "string" && /^0\.0\.\d+$/.test(mine)) {
        try {
          localStorage.setItem(namespacedInbox, mine);
        } catch {
          // Ignore storage errors.
        }
      }
    }
    try {
      localStorage.removeItem(INBOX_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  // 4. Bubbles & self-notes were always namespaced from introduction; purge any stray un-namespaced keys.
  for (const key of [LOCAL_SELF_KEY, SELF_BUBBLE_KEY, BUBBLE_KEY] as const) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors.
    }
  }

  // 5. Legacy servers & invites (C8).
  migrateLegacyServersForAccount(accountId);
}

function readAccountJson<T>(key: string, accountId: string, fallback: T): T {
  // Strictly read only this account's namespaced key. Never fall back to
  // un-namespaced legacy keys so another account's cached threads, groups,
  // or message history can never bleed across accounts on a shared browser.
  return readJson(accountStorageKey(key, accountId), fallback);
}

function writeAccountJson(key: string, accountId: string, value: unknown): void {
  writeJson(accountStorageKey(key, accountId), value);
}

function accountPaymentStoragePresent(accountId: string): boolean {
  return (
    localStorage.getItem(`gram-pending-payments:${accountId}`) !== null ||
    localStorage.getItem(accountStorageKey(BUBBLE_KEY, accountId)) !== null
  );
}

function defaultBlobStore(): BlobStore {
  const endpoint = blobStoreEndpoint();
  return endpoint ? createHttpBlobStore(endpoint) : createUnconfiguredBlobStore();
}

function utcStamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function nonceHex(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

class ChannelServerLookupError extends Error {
  constructor(cause: unknown) {
    super("Could not check the server. No channel was created. Please try again.", { cause });
    this.name = "ChannelServerLookupError";
  }
}

const typingWrappers = new WeakMap<
  GramApiSession["client"],
  GramApiSession["client"]["typingIndicatorsSettingsUpdate"]
>();

export function createChatService(
  mirror: MirrorClient = createMirrorClient(),
  directoryTopic: string | null = directoryTopicId(),
  keyStoreFor: (name: string) => KeyStore = indexedDbKeyStore,
  blobStore: BlobStore = defaultBlobStore(),
  options: ChatServiceOptions = {},
): ChatService {
  const apiUrl = options.apiUrl === undefined ? gramApiUrl() : options.apiUrl;
  const baseFetch = options.fetch ?? fetch;
  let chatStateRetryAfterAt = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const id = installationId();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const path = new URL(requestUrl(input), "https://gram.invalid").pathname;
    const isChatState =
      path.endsWith("/v1/me/chat-state") ||
      path.includes("/v1/me/chat-state/threads/") ||
      path.endsWith("/v1/me/settings");
    const authorization = headers.get("authorization");
    if (
      isChatState &&
      authorization?.startsWith("Bearer ") &&
      chatStateControl?.deadTokens.has(authorization.slice(7))
    ) {
      throw new ApiError(401, "UNAUTHORIZED", "access token is invalid", null);
    }
    let response: Response;
    if (!id) response = await retryTransientFetch(input, init);
    else {
      headers.set(INSTALLATION_HEADER, id);
      response = await retryTransientFetch(input, { ...init, headers });
    }
    if (
      response.status === 429 &&
      (isChatState || path.includes("/v1/auth/refresh") || path.includes("/v1/auth/challenge") || path.includes("/v1/auth/token"))
    ) {
      const delay = parseRetryAfter(response.headers.get("retry-after"));
      if (delay > 0) chatStateRetryAfterAt = Math.max(chatStateRetryAfterAt, Date.now() + delay);
    }
    return response;
  };
  let apiSession: GramApiSession | null = apiUrl
    ? createGramApiSession({ baseUrl: apiUrl, fetch: fetchImpl })
    : null;
  let liveBlobs = blobStore;

  const AUTH_FAILURE_MESSAGE =
    "Could not authenticate your session with Gram. Please reconnect your wallet and try again.";
  const DEVICE_LINK_REQUIRED_MESSAGE =
    "Sign the device link request in your wallet (HashPack) to finish linking this device.";

  /**
   * Incremented on disconnect() and on every account switch so an ensureReady()
   * or authenticate() started for a previous account / logged-out session can be
   * detected as stale and stopped before it mutates the current state.
   */
  let lifecycle = 0;

  const TRANSIENT_RETRY_DELAY_MS = 500;
  const DEVICE_REGISTER_RETRY_DELAY_MS = 1_200;
  const DEVICE_REGISTER_VISIBLE_WAIT_MS = 3_000;

  function requestUrl(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
  }

  function cloneRequestInput(input: RequestInfo | URL): RequestInfo | URL {
    if (typeof Request !== "undefined" && input instanceof Request) return input.clone();
    return input;
  }

  /**
   * Retry a Gram API fetch once after a short delay when the browser drops the
   * request (iOS Safari "Load failed" right after returning from HashPack, or a
   * brief relay restart). A logout / wallet switch during the delay cancels the retry.
   */
  function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
    if (init?.method) return init.method.toUpperCase();
    if (typeof Request !== "undefined" && input instanceof Request) return input.method.toUpperCase();
    return "GET";
  }

  function hasIdempotencyKey(input: RequestInfo | URL, init?: RequestInit): boolean {
    const headers = new Headers(
      init?.headers ??
        (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),
    );
    return headers.has("idempotency-key") || headers.has("x-idempotency-key");
  }

  /**
   * Only retry calls that are safe to repeat: GET/HEAD, auth endpoints, device prepare,
   * or requests carrying an idempotency key. Never blindly repeat creates such as
   * POST /v1/groups or /v1/topics, or key-package claims.
   */
  function isSafeToRetry(input: RequestInfo | URL, init: RequestInit | undefined, url: string): boolean {
    const method = requestMethod(input, init);
    if (method === "GET" || method === "HEAD") return true;
    let path = url;
    try {
      path = new URL(url, "https://gram.invalid").pathname;
    } catch {
      // keep raw url
    }
    if (path.includes("/v1/auth/")) return true;
    if (path.includes("/v1/devices/prepare")) return true;
    return hasIdempotencyKey(input, init);
  }

  function requestPath(url: string): string {
    try {
      return new URL(url, "https://gram.invalid").pathname;
    } catch {
      return url;
    }
  }

  /**
   * iOS suspends the page while the user is in HashPack. If a retry would fire while
   * the document is still hidden, wait (bounded) until it is visible again so the
   * request goes out on awake sockets.
   */
  async function waitUntilVisible(maxMs: number): Promise<void> {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", onVisible);
        if (typeof window !== "undefined") window.removeEventListener("pageshow", onVisible);
        resolve();
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") finish();
      };
      const timer = setTimeout(finish, maxMs);
      document.addEventListener("visibilitychange", onVisible);
      if (typeof window !== "undefined") window.addEventListener("pageshow", onVisible);
    });
  }

  async function retryTransientFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = requestUrl(input);
    const retryable = url.includes("/v1/") && isSafeToRetry(input, init, url);
    const epoch = lifecycle;
    const accountId = session?.accountId ?? null;
    const stale = () => epoch !== lifecycle || (session?.accountId ?? null) !== accountId;
    // POST /v1/devices/register is idempotent for a given signed binding, and it is the
    // first request fired right after the user approves in HashPack and returns to iOS.
    // Give it two retries (500ms, then 1200ms) so an approved signature is not dropped.
    const isRegister = url.includes("/v1/") && requestPath(url).includes("/v1/devices/register");
    const delays = isRegister
      ? [TRANSIENT_RETRY_DELAY_MS, DEVICE_REGISTER_RETRY_DELAY_MS]
      : [TRANSIENT_RETRY_DELAY_MS];
    let lastCause: unknown;
    try {
      return await baseFetch(cloneRequestInput(input), init);
    } catch (cause) {
      if (!isTransientNetworkError(cause) || !url.includes("/v1/")) throw cause;
      if (!retryable && !isRegister) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
      lastCause = cause;
    }
    for (const delay of delays) {
      if (stale()) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (isRegister) await waitUntilVisible(DEVICE_REGISTER_VISIBLE_WAIT_MS);
      if (stale()) throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
      try {
        return await baseFetch(cloneRequestInput(input), init);
      } catch (retryCause) {
        if (!isTransientNetworkError(retryCause)) throw retryCause;
        lastCause = retryCause;
      }
    }
    void lastCause;
    throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
  }
  let authInFlight: { key: string; promise: Promise<void> } | null = null;
  let deviceBindRequired = false;

  function isStale(epoch: number, accountId: string): boolean {
    return epoch !== lifecycle || session?.accountId !== accountId;
  }

  function isAuthFailure(cause: unknown): boolean {
    if (cause instanceof ApiError) {
      if (cause.status === 401) return true;
      if (cause.code === "UNAUTHORIZED") return true;
    }
    return cause instanceof Error && /missing (bearer|access) token/i.test(cause.message);
  }

  function isDeviceNotActiveError(cause: unknown): boolean {
    if (cause instanceof ApiError && cause.status === 401) {
      if (cause.code === "DEVICE_NOT_ACTIVE") return true;
      if (/device is not an active device/i.test(cause.message)) return true;
    }
    return false;
  }

  function formatAuthError(cause: unknown): Error {
    if (cause instanceof Error) {
      if (
        cause.message === DEVICE_LIMIT_NOTICE ||
        cause.message === DEVICE_LINK_REQUIRED_MESSAGE ||
        /Sign the device link request|cannot sign a Gram device binding|signature Gram could not normalize/i.test(
          cause.message,
        )
      ) {
        return cause;
      }
    }
    return new Error(AUTH_FAILURE_MESSAGE);
  }

  /** Single-flight challenge/verify for the currently connected account. */
  async function authenticateApi(interactive = true, explicit = false): Promise<void> {
    const api = apiSession;
    const current = session;
    const device = storedDevice;
    if (!api) return;
    if (!current || !device) throw new Error(AUTH_FAILURE_MESSAGE);
    const epoch = lifecycle;
    const accountId = current.accountId;
    // Passive and interactive auth never share a single-flight promise, so a passive
    // refresh can neither suppress nor be joined by an interactive re-link.
    const key = `${epoch}:${accountId}:${interactive ? "i" : "p"}`;
    if (authInFlight && authInFlight.key === key) return authInFlight.promise;
    const promise = (async () => {
      let activeDevice = device;
      let relinked = false;
      try {
        await api.authenticate(accountId, activeDevice);
      } catch (cause) {
        // When POST /v1/auth/token rejects with 401 DEVICE_NOT_ACTIVE, this browser's
        // local device key is not registered in /v1/directory/:account. Route through
        // bindDeviceIfNeeded (bounded to 1 re-link attempt) instead of looping 401s.
        if (!isDeviceNotActiveError(cause)) throw cause;
        if (isStale(epoch, accountId) || apiSession !== api) throw cause;
        deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
        if (!interactive) {
          // Passive refresh must not wait on an interactive HashPack signature.
          throw new PassiveDeviceLinkRequired();
        }
        activeDevice = await bindDeviceWithRevokeRecovery(current, epoch, interactive, explicit);
        if (isStale(epoch, accountId) || apiSession !== api) return;
        await api.authenticate(accountId, activeDevice);
        relinked = true;
      }
      if (isStale(epoch, accountId) || apiSession !== api) return;
      if (!api.tokens?.access) throw new Error(AUTH_FAILURE_MESSAGE);
      deviceBindRequired = false;
      const pausedChatState = chatStateControl;
      if (
        pausedChatState?.authBlocked &&
        pausedChatState.api === api &&
        pausedChatState.epoch === epoch &&
        !pausedChatState.deadTokens.has(api.tokens.access)
      ) {
        setTimeout(() => {
          if (chatControlCurrent(pausedChatState) && !pausedChatState.recovery) {
            void syncChatStateInternal(true);
          }
        }, 0);
      }
      if (relinked) {
        try {
          const listed = await api.client.devicesList();
          if (isStale(epoch, accountId) || apiSession !== api) return;
          const mine = listed.find((item) => item.deviceId === activeDevice.material.deviceId);
          if (mine) {
            inboxTopic = mine.inboxTopic;
            localStorage.setItem(accountStorageKey(INBOX_KEY, accountId), inboxTopic);
          }
          await uploadKeyPackages();
          await syncDirectory();
        } catch {
          // Tokens are already active; auxiliary sync will retry on next refresh.
        }
        if (!isStale(epoch, accountId) && apiSession === api) {
          // Device link finished through 401 DEVICE_NOT_ACTIVE recovery: load pending
          // friend requests, server groups and the inbox right away so Requests (N),
          // groups and new chats update without waiting for the next poll tick.
          void refreshFriendRequestsForEpoch(epoch, accountId, api, interactive).catch(() => {});
          void syncServerGroups(epoch, accountId, api, interactive).catch(() => {});
          void syncServerCommunities(epoch, accountId, api, interactive).catch(() => {});
          void pollInboxInternal(interactive)
            .then(() => {
              if (isStale(epoch, accountId) || apiSession !== api) return;
              topicSync?.update(watchedTopics());
              emitThreadPeers(accountId);
              notifyRealtime();
            })
            .catch(() => {});
          if (!topicSync) startRealtime();
        }
      }
    })();
    const entry = { key, promise };
    authInFlight = entry;
    try {
      await promise;
    } finally {
      if (authInFlight === entry) authInFlight = null;
    }
  }

  async function ensureApiAuthenticated(interactive = true, explicit = false): Promise<void> {
    if (!apiSession || !session) return;
    if (apiSession.tokens?.access) return;
    try {
      await authenticateApi(interactive, explicit);
    } catch (cause) {
      if (!interactive && cause instanceof PassiveDeviceLinkRequired) throw cause;
      throw formatAuthError(cause);
    }
  }

  /**
   * Run an authenticated /v1 call. Authenticates first when the bearer token is
   * missing, and on HTTP 401 / UNAUTHORIZED re-authenticates once and retries.
   */
  async function withApiAuth<T>(
    run: () => Promise<T>,
    interactive = true,
    explicit = false,
  ): Promise<T> {
    if (!apiSession || !session) return run();
    await ensureApiAuthenticated(interactive, explicit);
    try {
      return await run();
    } catch (cause) {
      if (!isAuthFailure(cause)) throw cause;
      try {
        await authenticateApi(interactive, explicit);
      } catch (authCause) {
        if (!interactive && authCause instanceof PassiveDeviceLinkRequired) throw authCause;
        throw formatAuthError(authCause);
      }
      try {
        return await run();
      } catch (retryCause) {
        if (isAuthFailure(retryCause)) throw formatAuthError(retryCause);
        throw retryCause;
      }
    }
  }

  const PUBLIC_CLIENT_METHODS = new Set<string>([
    "authChallenge",
    "authToken",
    "authRefresh",
    "authLogout",
    "devicesPrepare",
    "devicesRegister",
    // Optional bearer: a wallet-signed KEY_REVOKE is accepted without a token, and
    // revoking this device clears the tokens before later revocations are published.
    "devicesRevoke",
    "directoryGet",
    "directoryBatch",
    "invitesGet",
    "blobsGetUrl",
    "wsUrl",
    "exploreWallets",
    "exploreWallet",
    "exploreServers",
  ]);
  const guardedClients = new WeakSet<object>();
  /** Unguarded originals, so passive refresh can call them through passive withApiAuth. */
  const originalClientMethods = new WeakMap<object, Record<string, (...args: unknown[]) => Promise<unknown>>>();

  /** Wrap every bearer-protected client method with withApiAuth (in place). */
  function guardApiSession(api: GramApiSession | null): void {
    if (!api || guardedClients.has(api.client)) return;
    guardedClients.add(api.client);
    const client = api.client as unknown as Record<string, unknown>;
    const originals: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    for (const name of Object.keys(client)) {
      const original = client[name];
      if (typeof original !== "function") continue;
      const fn = original as (...args: unknown[]) => Promise<unknown>;
      originals[name] = (...args: unknown[]) => fn.apply(client, args);
      if (PUBLIC_CLIENT_METHODS.has(name)) continue;
      client[name] = (...args: unknown[]) => withApiAuth(() => fn.apply(client, args));
    }
    originalClientMethods.set(api.client, originals);
  }

  /**
   * Call a bearer-protected client method for a passive Refresh: auth recovery is
   * scoped to this call ({ interactiveDeviceLink: false }) and never prompts HashPack.
   */
  function passiveClientCall<T>(api: GramApiSession, name: string, ...args: unknown[]): Promise<T> {
    const originals = originalClientMethods.get(api.client);
    const fn =
      originals?.[name] ??
      ((api.client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!);
    if (PUBLIC_CLIENT_METHODS.has(name)) return fn(...args) as Promise<T>;
    return withApiAuth(() => fn(...args), false) as Promise<T>;
  }

  /**
   * Bearer-protected client whose auth / 401 DEVICE_NOT_ACTIVE recovery is explicit:
   * it may re-open the HashPack device-link prompt after a rejection. Only explicit
   * user actions use it, and only along their own call chain, so a concurrent
   * background ensureReady()/poll never inherits explicitness.
   */
  function explicitApiClient(api: GramApiSession): GramApiSession["client"] {
    return new Proxy(api.client, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof prop !== "string" || typeof value !== "function") return value;
        const originals = originalClientMethods.get(api.client);
        const fn =
          originals?.[prop] ?? (value as (...args: unknown[]) => Promise<unknown>);
        if (PUBLIC_CLIENT_METHODS.has(prop)) {
          return (...args: unknown[]) => fn(...args);
        }
        return (...args: unknown[]) => withApiAuth(() => fn(...args), true, true);
      },
    });
  }

  function freshApiSession(): void {
    apiSession = apiUrl ? createGramApiSession({ baseUrl: apiUrl, fetch: fetchImpl }) : null;
    guardApiSession(apiSession);
    if (apiSession && !blobStore.configured) {
      liveBlobs = createApiBlobStore(apiSession.client, fetchImpl);
    }
  }

  guardApiSession(apiSession);
  if (apiSession && !blobStore.configured) {
    liveBlobs = createApiBlobStore(apiSession.client, fetchImpl);
  }

  function redeemedPayments(accountId: string): Set<string> {
    const stored = readAccountJson<string[]>(PAYMENT_KEY, accountId, []);
    return new Set(Array.isArray(stored) ? stored : []);
  }

  function rememberPayment(accountId: string, redemptionKey: string): void {
    const current = redeemedPayments(accountId);
    current.add(redemptionKey);
    writeAccountJson(PAYMENT_KEY, accountId, [...current]);
  }

  let pendingChannelBinding: { serverId: string; channelId: string; verified?: boolean } | null = null;
  let engine: MlsEngine | null = null;
  let storedDevice: StoredDevice | null = null;
  let session: HederaWalletSession | null = null;
  let paymentEpoch = 0;
  const threads = new Map<string, ThreadState>();
  const pendingConversationCleanups = new Map<string, { deviceId: string; topics: string[] }>();
  const groups = new Map<string, GroupRecord>();
  const topicConversationIds = new Map<string, string>();
  /** Highest sequence observed per topic, so receipt acks never exceed the topic head (400). */
  const topicHeadSeq = new Map<string, number>();
  /** Detached conversations removed from view until the server confirms current access. */
  const pendingDetached = new Map<
    string,
    { groups: GroupRecord[]; threads: Map<string, ThreadState>; topics: Set<string> }
  >();
  let detachRevision = 0;
  let detachedRefreshScheduled = false;
  let directoryCursor = 0;
  const bindings: VerifiedBinding[] = [];
  const revoked = new Set<string>();
  const deviceLabels = new Map<string, string>();
  const activeDevices = new Map<string, Set<string>>();
  let activeDirectoryTopic = directoryTopic;
  let inboxTopic: string | null = null;
  let topicSync: TopicSync | null = null;
  const watchedAccounts = new Set<string>();
  const realtimeListeners = new Set<() => void>();
  const KEYPACKAGE_MAINTAIN_INTERVAL_MS = 5 * 60_000;
  let lastKeyPackageUploadAt = 0;
  let keyPackageMaintainInFlight: Promise<void> | null = null;
  let pendingRetryInFlight: Promise<void> | null = null;
  const serverPendingByGroup = new Map<string, PendingGroupMember[]>();
  const completingPendingKeys = new Set<string>();
  /** Server avatars cached by account and content hash. In memory only. */
  const avatarCache = new Map<string, string>();
  const communityAvatarCache = new Map<string, string>();
  const communityListeners = new Set<(communities: ServerRecord[]) => void>();
  /** Groups for which the latest server list reported pending members authoritatively. */
  const serverPendingKnownGroups = new Set<string>();
  let avatarSyncRevision = 0;
  const avatarRevisionByGroup = new Map<string, number>();

  function avatarCacheKey(account: string, hash: string): string {
    return account + ":" + hash;
  }

  function dropServerPending(groupId: string, account: string): void {
    const cur = serverPendingByGroup.get(groupId);
    if (!cur) return;
    const next = cur.filter((entry) => entry.accountId !== account);
    if (next.length > 0) serverPendingByGroup.set(groupId, next);
    else serverPendingByGroup.delete(groupId);
  }

  function isRemovedPending(group: GroupRecord, item: PendingGroupMember): boolean {
    const blocked = group.removedMembers?.[item.accountId];
    return Boolean(blocked && blocked.includes(item.invitedAt));
  }

  function clearGroupSyncMemory(): void {
    pendingDetached.clear();
    detachRevision += 1;
    detachedRefreshScheduled = false;
    serverPendingByGroup.clear();
    serverPendingKnownGroups.clear();
    completingPendingKeys.clear();
    avatarCache.clear();
    communityAvatarCache.clear();
    avatarRevisionByGroup.clear();
  }
  /** Reassembly buffers for group photo parts received from other members. */
  const photoParts = new Map<string, Map<number, GroupPhotoPart>>();
  const groupListeners = new Set<(groups: GroupRecord[]) => void>();

  function removeDetachedCommunityEntries(
    accountId: string,
    entries: ReadonlyArray<{ id: string; localId?: string; topicId: string | null }>,
  ): void {
    if (entries.length === 0) return;
    const ids = new Set(entries.flatMap((e) => (e.localId ? [e.id, e.localId] : [e.id])));
    const topics = new Set(entries.flatMap((e) => (e.topicId ? [e.topicId] : [])));
    let changed = false;
    const next = listServers(accountId).map((server) => {
      const keptGroups = (server.groups ?? []).filter(
        (g) => !ids.has(g.id) && !(g.topicId && topics.has(g.topicId)),
      );
      const keptChannels = (server.channels ?? []).filter(
        (c) => !ids.has(c.groupId) && !ids.has(c.id),
      );
      if (
        keptGroups.length === (server.groups ?? []).length &&
        keptChannels.length === (server.channels ?? []).length
      )
        return server;
      changed = true;
      return {
        ...server,
        ...(server.groups ? { groups: keptGroups } : {}),
        channels: keptChannels,
      };
    });
    if (changed) {
      replaceServers(next, accountId);
      emitCommunities();
    }
  }

  function emitCommunities(): void {
    const list = session ? listServers(session.accountId) : [];
    for (const listener of communityListeners) listener(list);
  }

  function mapApiServerToRecord(
    srv: ApiServer,
    accountId: string,
    avatarDataUrl: string | null | undefined,
    existing?: ServerRecord,
  ): ServerRecord {
    const groupsList = srv.groups ?? existing?.groups ?? [];
    const annGroup = groupsList.find((g) => g.isAnnouncement);
    const channels = annGroup
      ? [{ id: annGroup.id, name: annGroup.name ?? "Announcements", groupId: annGroup.id }]
      : (existing?.channels ?? []);
    const role = srv.role ?? existing?.role ?? (srv.owner === accountId ? "owner" : "member");
    const admins = role === "owner" || role === "admin" ? [accountId] : (existing?.admins ?? []);
    const members = existing?.members?.includes(accountId)
      ? existing.members
      : [...(existing?.members ?? []), accountId];
    return {
      id: srv.id,
      name: srv.name,
      description: srv.description ?? existing?.description ?? "",
      icon: srv.icon ?? null,
      avatarHash: srv.avatarHash ?? null,
      avatarDataUrl:
        avatarDataUrl !== undefined
          ? avatarDataUrl
          : srv.avatarHash === null
            ? null
            : (existing?.avatarDataUrl ?? null),
      owner: srv.owner,
      role,
      memberCount: srv.memberCount ?? existing?.memberCount ?? members.length,
      announcementsConversationId:
        srv.announcementsConversationId ?? existing?.announcementsConversationId ?? null,
      generalConversationId:
        srv.generalConversationId ?? existing?.generalConversationId ?? null,
      createdAt: srv.createdAt ?? existing?.createdAt,
      groups: groupsList,
      admins,
      members,
      pending: existing?.pending ?? [],
      channels,
    };
  }

  async function syncServerCommunities(
    epoch: number,
    accountId: string,
    api: GramApiSession,
    interactive = false,
  ): Promise<ServerRecord[]> {
    const startedAtDetach = detachRevision;
    let listed: { servers: ApiServer[] };
    try {
      listed = interactive
        ? await withApiAuth(() => api.client.serversList())
        : await passiveClientCall<{ servers: ApiServer[] }>(api, "serversList");
    } catch {
      return listServers(accountId);
    }
    if (isStale(epoch, accountId) || apiSession !== api) return listServers(accountId);
    const existingList = listServers(accountId);
    const existingById = new Map(existingList.map((s) => [s.id, s]));
    const resolvedAvatars = new Map<string, string | null>();
    const needAvatar = listed.servers.filter(
      (s) => typeof s.avatarHash === "string" && s.avatarHash.length > 0,
    );
    for (let offset = 0; offset < needAvatar.length; offset += 6) {
      await Promise.all(
        needAvatar.slice(offset, offset + 6).map(async (srv) => {
          const hash = srv.avatarHash as string;
          const cacheKey = avatarCacheKey(accountId, hash);
          const cached = communityAvatarCache.get(cacheKey);
          if (cached !== undefined) {
            resolvedAvatars.set(srv.id, cached);
            return;
          }
          const local = existingById.get(srv.id)?.avatarDataUrl ?? null;
          const localHash = local ? await groupAvatarHash(local) : null;
          if (isStale(epoch, accountId) || apiSession !== api) return;
          if (local && localHash === hash && isValidGroupAvatarDataUrl(local)) {
            communityAvatarCache.set(cacheKey, local);
            resolvedAvatars.set(srv.id, local);
            return;
          }
          try {
            const options = localHash ? { ifNoneMatch: '"' + localHash + '"' } : {};
            const fetched = interactive
              ? await withApiAuth(() => api.client.serversAvatar(srv.id, options))
              : await passiveClientCall<ServerAvatarResponse | null>(
                  api,
                  "serversAvatar",
                  srv.id,
                  options,
                );
            if (isStale(epoch, accountId) || apiSession !== api) return;
            if (fetched === null) {
              resolvedAvatars.set(srv.id, local);
            } else if (fetched && fetched.serverId === srv.id) {
              if (fetched.avatar === null) {
                resolvedAvatars.set(srv.id, null);
              } else if (isValidGroupAvatarDataUrl(fetched.avatar) && fetched.avatarHash) {
                communityAvatarCache.set(
                  avatarCacheKey(accountId, fetched.avatarHash),
                  fetched.avatar,
                );
                resolvedAvatars.set(srv.id, fetched.avatar);
              }
            }
          } catch {
            // Keep local copy on transient failure.
          }
        }),
      );
      if (isStale(epoch, accountId) || apiSession !== api) return listServers(accountId);
    }

    // A list requested before a detach event may still contain the attached group.
    if (startedAtDetach !== detachRevision) return listServers(accountId);
    // N-R2-3: a successful GET /v1/servers is authoritative, so an empty list clears the
    // cache (the user left or lost every community elsewhere). Fetch errors returned early above.
    const mapped = listed.servers.map((srv) =>
      mapApiServerToRecord(
        srv,
        accountId,
        srv.avatarHash ? resolvedAvatars.get(srv.id) : null,
        existingById.get(srv.id),
      ),
    );
    replaceServers(mapped, accountId);
    emitCommunities();
    return mapped;
  }
  const threadPeerListeners = new Set<(peers: AccountId[]) => void>();
  const threadActivityListeners = new Set<(activity: Record<string, ThreadActivity>) => void>();
  const threadActivity = new Map<string, ThreadActivity>();
  const RESTORE_CONCURRENCY = 4;
  const friendRequestListeners = new Set<(state: FriendRequestsListResponse) => void>();
  let friendRequestsState: FriendRequestsListResponse = EMPTY_FRIEND_REQUESTS;

  function emitGroups(): void {
    const snapshot = [...groups.values()];
    for (const listener of groupListeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener errors must not break chat service state updates.
      }
    }
  }

  /** Run `fn` over items with at most `limit` in flight at once. */
  async function mapBounded<T>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<void>,
  ): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await fn(items[index]!);
      }
    });
    await Promise.all(workers);
  }

  function readCachedBubbles(accountId: string): Record<string, ChatBubble[]> {
    const stored = readAccountJson<Record<string, ChatBubble[]>>(BUBBLE_KEY, accountId, {});
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  }

  function bubbleIdentity(bubble: ChatBubble): string {
    if (bubble.id) return `id:${bubble.id}`;
    if (bubble.consensusTimestamp) return `ts:${bubble.consensusTimestamp}|${bubble.from}`;
    return [
      bubble.consensusTimestamp ?? "",
      bubble.from,
      bubble.text ?? "",
      bubble.amount ?? "",
      bubble.attachment?.ct_sha256 ?? bubble.attachment?.name ?? "",
    ].join("|");
  }

  function writeCachedBubblesForThread(accountId: string, key: string, list: ChatBubble[]): void {
    if (key === accountId) {
      writeAccountJson(SELF_BUBBLE_KEY, accountId, list.slice(-MAX_CACHED_BUBBLES));
      return;
    }
    const stored = readCachedBubbles(accountId);
    stored[key] = list.slice(-MAX_CACHED_BUBBLES);
    writeAccountJson(BUBBLE_KEY, accountId, stored);
  }

  /** Append decrypted bubbles to this account's cached history (deduplicated, preserving edits/deletes). */
  function upsertPaymentBubble(accountId: string, key: string, bubble: ChatBubble): ChatBubble {
    if (key === accountId) return bubble;
    const stored = readCachedBubbles(accountId);
    const list = [...(stored[key] ?? [])];
    const idx = list.findIndex(
      (existing) =>
        (bubble.id && existing.id === bubble.id) ||
        (bubble.transactionId &&
          existing.transactionId &&
          paymentTransactionIdsEqual(existing.transactionId, bubble.transactionId)),
    );
    if (idx >= 0) list[idx] = { ...list[idx], ...bubble, id: list[idx]?.id ?? bubble.id };
    else list.push(bubble);
    stored[key] = list.slice(-MAX_CACHED_BUBBLES);
    writeAccountJson(BUBBLE_KEY, accountId, stored);
    notifyRealtime();
    return idx >= 0 ? list[idx]! : bubble;
  }

  function rememberBubbles(accountId: string, key: string, bubbles: ChatBubble[]): void {
    if (bubbles.length === 0 || key === accountId) return;
    const stored = readCachedBubbles(accountId);
    const list = [...(stored[key] ?? [])];
    let changed = false;
    for (const bubble of bubbles) {
      const idx = list.findIndex(
        (existing) =>
          (bubble.id && existing.id && existing.id === bubble.id) ||
          (bubble.consensusTimestamp &&
            existing.consensusTimestamp &&
            existing.consensusTimestamp === bubble.consensusTimestamp) ||
          bubbleIdentity(existing) === bubbleIdentity(bubble),
      );
      if (idx >= 0) {
        const existing = list[idx]!;
        if (existing.deleted && !bubble.deleted) continue;
        if (bubble.deleted && !existing.deleted) {
          list[idx] = bubble;
          changed = true;
          continue;
        }
        if ((bubble.editRev ?? 0) > (existing.editRev ?? 0)) {
          list[idx] = bubble;
          changed = true;
        }
        continue;
      }
      list.push(bubble);
      changed = true;
    }
    if (!changed) return;
    stored[key] = list.slice(-MAX_CACHED_BUBBLES);
    writeAccountJson(BUBBLE_KEY, accountId, stored);
  }

  function cachedBubblesFor(accountId: string, key: string): ChatBubble[] {
    return dropClearedBubbles(accountId, key, readCachedBubbles(accountId)[key] ?? []);
  }

  function savedThreadPeers(accountId: string): AccountId[] {
    return Object.keys(readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {})).filter(
      (peer) => peer !== accountId && !peer.startsWith("group:"),
    );
  }

  function emitEmptyThreadPeers(): void {
    for (const listener of threadPeerListeners) {
      try {
        listener([]);
      } catch {
        // Listener errors must not break chat service state updates.
      }
    }
  }

  function snapshotThreadActivity(): Record<string, ThreadActivity> {
    return Object.fromEntries(threadActivity.entries());
  }

  function emitThreadActivity(): void {
    const snapshot = snapshotThreadActivity();
    for (const listener of threadActivityListeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  function emitThreadPeers(accountId: string): void {
    if (session?.accountId !== accountId) return;
    const peers = new Set<AccountId>(savedThreadPeers(accountId));
    for (const key of threads.keys()) {
      if (key !== accountId && !key.startsWith("group:")) peers.add(key);
    }
    const snapshot = [...peers];
    for (const listener of threadPeerListeners) {
      try {
        listener(snapshot);
      } catch {
        // Listener errors must not break chat service state updates.
      }
    }
  }

  /**
   * Restore saved DM + group MLS state from local storage with bounded concurrency.
   * Never overwrites a thread that is already in memory (e.g. one just joined from a
   * Welcome), and never writes into shared maps once the account changed.
   */
  async function restoreSavedThreads(epoch: number, accountId: string): Promise<void> {
    const stale = () => isStale(epoch, accountId);
    markStartupStart("mls-restore");
    try {
      await restoreSavedThreadsInner(epoch, accountId, stale);
    } finally {
      markStartupEnd("mls-restore");
    }
  }

  async function restoreSavedThreadsInner(_epoch: number, accountId: string, stale: () => boolean): Promise<void> {
    const storedThreads = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
    const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
    const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
    const jobs: Array<{ key: string; topicId: string }> = [];
    for (const [peer, topicId] of Object.entries(storedThreads)) {
      jobs.push({ key: peer, topicId });
    }
    for (const group of readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, [])) {
      if (stale()) return;
      if (!groups.has(group.id)) groups.set(group.id, group);
      jobs.push({ key: `group:${group.id}`, topicId: group.topicId });
    }
    // The thread the user has open is restored first.
    if (priorityRestoreKey) {
      jobs.sort((a, b) => Number(b.key === priorityRestoreKey) - Number(a.key === priorityRestoreKey));
    }
    await mapBounded(jobs, RESTORE_CONCURRENCY, async ({ key, topicId }) => {
      if (stale()) return;
      const startedAtDetach = detachRevision;
      const mls = await restoreThread(topicId);
      // A logout / account switch while restoring must not write this account's
      // topics into the shared maps now owned by the next account.
      if (stale()) return;
      if (
        startedAtDetach !== detachRevision &&
        key.startsWith("group:") &&
        !groups.has(key.slice("group:".length)) &&
        !threads.has(key)
      )
        return;
      const existing = threads.get(key);
      if (existing) {
        // GET /v1/conversations sync can add a DM/group placeholder with mls: null
        // before this restore runs. Fill in the saved MLS state instead of skipping,
        // otherwise the thread looks inactive and sends are queued as pending DMs.
        if (mls && !existing.mls && existing.topicId === topicId) {
          threads.set(key, { ...existing, mls });
        }
        return;
      }
      threads.set(key, {
        topicId,
        mls,
        cursor: cursors[topicId] ?? 0,
        startedAt: starts[topicId] ?? nowConsensusTimestamp(),
      });
    });
  }

  function hydrateLocalGroups(accountId: string): GroupRecord[] {
    const stored = readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, []);
    let pruned = false;
    const valid: GroupRecord[] = [];
    for (const group of stored) {
      if (!isAccountMember(group.members, accountId)) {
        pruned = true;
        continue;
      }
      valid.push(group);
      if (!groups.has(group.id)) {
        groups.set(group.id, group);
      }
    }
    if (pruned) {
      writeAccountJson(GROUP_KEY, accountId, valid);
    }
    emitGroups();
    emitCommunities();
    return [...groups.values()];
  }

  function persistGroups(accountId: string): void {
    // Never dump the shared in-memory map into another account's storage (or emit it)
    // once the active account changed or the user logged out.
    if (session?.accountId !== accountId) return;
    writeAccountJson(GROUP_KEY, accountId, [...groups.values()]);
    emitGroups();
  }

  /** Merge records into one account's own saved groups without touching shared state. */
  function mergeStoredGroups(accountId: string, records: GroupRecord[]): void {
    const stored = readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, []);
    const next = [...stored];
    for (const record of records) {
      const index = next.findIndex((item) => item.id === record.id);
      if (index >= 0) next[index] = record;
      else next.push(record);
    }
    writeAccountJson(GROUP_KEY, accountId, next);
  }

  function emitFriendRequests(next: FriendRequestsListResponse): void {
    friendRequestsState = next;
    for (const listener of friendRequestListeners) {
      try {
        listener(next);
      } catch {
        // Listener errors must not break chat service state updates.
      }
    }
  }

  /**
   * Merge groups the server knows about (GET /v1/conversations) into this account's
   * groups, so groups created on another device / browser show up here even when
   * localStorage is empty. Local records (matched by conversation id or topic id)
   * keep their local name and metadata. Never throws: a transient list failure must
   * not break login or refresh. Every step after the await is generation-guarded so
   * a late response for a previous account can never touch the current account.
   */
  async function syncServerGroupsWithResult(epoch: number, accountId: string, api: GramApiSession): Promise<boolean> {
    return syncServerGroups(epoch, accountId, api, false);
  }

  async function syncServerGroups(
    epoch: number,
    accountId: string,
    api: GramApiSession | null,
    interactive = true,
  ): Promise<boolean> {
    if (!api) return false;
    const startedAtDetach = detachRevision;
    let listed: { conversations: ConversationSummary[] };
    try {
      listed = interactive
        ? await withApiAuth(() => api.client.conversationsList())
        : await passiveClientCall<{ conversations: ConversationSummary[] }>(api, "conversationsList");
    } catch {
      return false;
    }
    if (isStale(epoch, accountId) || apiSession !== api) return false;
    if (startedAtDetach !== detachRevision) return false;
    if (!listed || !Array.isArray(listed.conversations)) return false;
    for (const conv of listed.conversations) {
      if (conv.topicId && conv.id) topicConversationIds.set(conv.topicId, conv.id);
    }

    // Include anything saved for this account that is not in memory yet, only when
    // the account is actually a member.
    for (const group of readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, [])) {
      if (!isAccountMember(group.members, accountId)) {
        continue;
      }
      if (!groups.has(group.id)) groups.set(group.id, group);
    }

    // Only accept server conversations where the authenticated account is listed as a member.
    const memberConversations = listed.conversations.filter((conv) =>
      isAccountMember(conv.members, accountId),
    );

    const serverAllTopics = new Set<string>(
      memberConversations.map((conv) => conv.topicId).filter(isRemoteTopicId),
    );
    const serverDmPeers = new Set<string>();
    const serverDmTopics = new Set<string>();
    const serverListedGroupIds = new Set<string>();
    const serverListedGroupTopics = new Set<string>();
    const nextActivity = new Map<string, ThreadActivity>();
    let serverSelfDmTopic: string | null = null;

    // DMs created on this or another device: remember the peer -> topic mapping so the
    // DM row comes back after a reload even when local THREAD_KEY is missing it.
    const storedDmThreads = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
    const cachedBubbles = readCachedBubbles(accountId);
    let dmChanged = false;
    let bubblesChanged = false;

    for (const conv of memberConversations) {
      if (conv.kind !== "dm") continue;
      if (!isRemoteTopicId(conv.topicId)) continue;
      // Self-chat DM (Saved Notes): reuse the single server self-topic without treating it as a group or peer DM.
      const isSelfDm = conv.members.length === 1 && conv.members[0] === accountId;
      if (isSelfDm) {
        if (!serverSelfDmTopic) serverSelfDmTopic = conv.topicId;
        if (conv.messageCount !== undefined || conv.lastMessageAt !== undefined) {
          nextActivity.set(accountId, {
            messageCount: conv.messageCount ?? 0,
            lastMessageAt: conv.lastMessageAt ?? null,
          });
        }
        continue;
      }
      const peer = conv.members.find((member) => member !== accountId);
      if (!peer) continue;
      serverDmPeers.add(peer);
      serverDmTopics.add(conv.topicId);
      if (conv.messageCount !== undefined || conv.lastMessageAt !== undefined) {
        nextActivity.set(peer, {
          messageCount: conv.messageCount ?? 0,
          lastMessageAt: conv.lastMessageAt ?? null,
        });
      }
      if (!storedDmThreads[peer]) {
        storedDmThreads[peer] = conv.topicId;
        dmChanged = true;
      }
      if (!threads.has(peer)) {
        const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
        const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
        threads.set(peer, {
          topicId: conv.topicId,
          mls: null,
          cursor: cursors[conv.topicId] ?? 0,
          startedAt: starts[conv.topicId] ?? nowConsensusTimestamp(),
        });
      }
    }

    // Re-point Saved Notes if the server has a canonical self-DM (even when local storage
    // previously pointed at a legacy phantom group topic), OR if the stored remote self-topic
    // is stale (not in GET /v1/conversations, e.g. deleted phantom topic). Preserve local
    // gram-self-notes / gram-self-bubbles and re-send unsynced notes to the new self-DM.
    const previousSelfTopic = storedDmThreads[accountId] ?? threads.get(accountId)?.topicId ?? null;
    const previousSelfWasStale =
      previousSelfTopic !== null &&
      isRemoteTopicId(previousSelfTopic) &&
      !serverAllTopics.has(previousSelfTopic);

    let targetSelfTopic: string | null = serverSelfDmTopic;
    if (!targetSelfTopic && previousSelfWasStale) {
      targetSelfTopic = await createSelfConversationTopic(accountId, false);
      if (isStale(epoch, accountId) || apiSession !== api) return false;
    }

    if (targetSelfTopic && storedDmThreads[accountId] !== targetSelfTopic) {
      storedDmThreads[accountId] = targetSelfTopic;
      dmChanged = true;
      const existingSelf = threads.get(accountId);
      if (existingSelf && existingSelf.topicId !== targetSelfTopic) {
        threads.set(accountId, { ...existingSelf, topicId: targetSelfTopic, cursor: 0 });
      }
      if (previousSelfWasStale) {
        await resendLocalSelfNotes(accountId, targetSelfTopic, false);
        if (isStale(epoch, accountId) || apiSession !== api) return false;
      }
    } else if (!targetSelfTopic && previousSelfWasStale) {
      const localFallback = `self:${accountId}`;
      storedDmThreads[accountId] = localFallback;
      dmChanged = true;
      const existingSelf = threads.get(accountId);
      if (existingSelf) {
        threads.set(accountId, { ...existingSelf, topicId: localFallback, cursor: 0 });
      }
    }

    // Reconcile cached remote DM threads: drop any remote peer DM the server says
    // this account is no longer a member of.
    for (const [peer, topicId] of Object.entries(storedDmThreads)) {
      if (peer === accountId || peer.startsWith("group:")) continue;
      if (!isRemoteTopicId(topicId)) continue;
      if (serverDmPeers.has(peer) || serverDmTopics.has(topicId)) continue;
      delete storedDmThreads[peer];
      threads.delete(peer);
      dmChanged = true;
      if (peer in cachedBubbles) {
        delete cachedBubbles[peer];
        bubblesChanged = true;
      }
    }
    for (const [key, thread] of [...threads.entries()]) {
      if (key === accountId || key.startsWith("group:")) continue;
      if (!isRemoteTopicId(thread.topicId)) continue;
      if (serverDmPeers.has(key) || serverDmTopics.has(thread.topicId)) continue;
      threads.delete(key);
      dmChanged = true;
    }

    if (isStale(epoch, accountId) || apiSession !== api) return false;
    if (dmChanged) {
      writeAccountJson(THREAD_KEY, accountId, storedDmThreads);
      emitThreadPeers(accountId);
      topicSync?.update(watchedTopics());
    }

    let changed = false;
    const avatarRevisionAtStart = avatarSyncRevision;
    const resolvedAvatars = new Map<string, string | null>();
    {
      const needed = memberConversations.filter(
        (conv) =>
          (conv.kind === "group" || conv.kind === "channel") &&
          typeof conv.avatarHash === "string" &&
          conv.avatarHash.length > 0,
      );
      for (let offset = 0; offset < needed.length; offset += 6) {
        await Promise.all(
          needed.slice(offset, offset + 6).map(async (conv) => {
            const hash = conv.avatarHash as string;
            const key = avatarCacheKey(accountId, hash);
            const cached = avatarCache.get(key);
            if (cached !== undefined) {
              resolvedAvatars.set(conv.id, cached);
              return;
            }
            const localGroup = [...groups.values()].find(
              (group) => group.id === conv.id || group.topicId === conv.topicId,
            );
            const local = localGroup?.lastServerAvatar;
            const localHash = local ? await groupAvatarHash(local) : null;
            if (isStale(epoch, accountId) || apiSession !== api) return false;
            if (local && localHash === hash && isValidGroupAvatarDataUrl(local)) {
              avatarCache.set(key, local);
              resolvedAvatars.set(conv.id, local);
              return;
            }
            try {
              const options = localHash ? { ifNoneMatch: '"' + localHash + '"' } : {};
              const fetched = interactive
                ? await withApiAuth(() => api.client.conversationsAvatar(conv.id, options))
                : await passiveClientCall<ConversationAvatarResponse | null>(
                    api,
                    "conversationsAvatar",
                    conv.id,
                    options,
                  );
              if (isStale(epoch, accountId) || apiSession !== api) return false;
              let avatar: string | null | undefined;
              let actualHash: string | null | undefined;
              if (fetched === null) {
                avatar = local;
                actualHash = localHash;
              } else if (fetched && fetched.conversationId === conv.id) {
                avatar = fetched.avatar;
                actualHash = fetched.avatarHash;
              }
              if (avatar === null) {
                resolvedAvatars.set(conv.id, null);
              } else if (isValidGroupAvatarDataUrl(avatar) && actualHash) {
                const computed = await groupAvatarHash(avatar);
                if (isStale(epoch, accountId) || apiSession !== api) return false;
                if (computed !== null && computed !== actualHash) return;
                avatarCache.set(avatarCacheKey(accountId, actualHash), avatar);
                resolvedAvatars.set(conv.id, avatar);
              }
            } catch {
              // Offline or failed: keep the local photo and try again on the next sync.
            }
          }),
        );
        if (isStale(epoch, accountId) || apiSession !== api) return false;
      }
    }
    if (startedAtDetach !== detachRevision) return false;
    // Reuse the previous local identity only when the server confirms this account is still
    // a member, so the restored thread keeps its decrypted history and encryption state.
    const restoredDetached: Array<{ groupId: string; topicId: string; thread?: ThreadState }> = [];
    for (const [conversationId, removed] of pendingDetached) {
      const conv = memberConversations.find((c) => c.id === conversationId);
      if (conv) {
        const previous = removed.groups.find((g) => g.id === conv.id || g.topicId === conv.topicId);
        if (previous && !groups.has(previous.id)) groups.set(previous.id, previous);
        const groupId = previous?.id ?? conv.id;
        restoredDetached.push({
          groupId,
          topicId: conv.topicId,
          thread: removed.threads.get("group:" + groupId),
        });
      } else {
        for (const previous of removed.groups) {
          const key = "group:" + previous.id;
          if (key in cachedBubbles) {
            delete cachedBubbles[key];
            bubblesChanged = true;
          }
          clearPendingGroupForAccount(accountId, previous.id);
        }
      }
    }
    pendingDetached.clear();

    const nextServerPending = new Map<string, PendingGroupMember[]>();
    const pendingSyncUploads: Array<{ groupId: string; account: string }> = [];
    for (const conv of memberConversations) {
      if (conv.kind === "channel") {
        // C6: Keep channel conversations in the authoritative listed sets so local channel
        // caches are never dropped during reconciliation.
        serverListedGroupIds.add(conv.id);
        if (isRemoteTopicId(conv.topicId)) serverListedGroupTopics.add(conv.topicId);
      } else if (conv.kind !== "group") {
        continue;
      }
      const serverName = typeof conv.name === "string" ? conv.name.trim() : "";
      const serverValue = serverName || null;
      const existing = [...groups.values()].find(
        (group) => group.id === conv.id || group.topicId === conv.topicId,
      );
      // The channels table stores bare names; the web client displays channels with '#'.
      const displayedServerName =
        serverName &&
        !conv.isAnnouncement &&
        (conv.kind === "channel" || existing?.kind === "channel") &&
        !serverName.startsWith("#")
          ? `#${serverName}`
          : serverName;
      // An unnamed one-member server group may be a legitimate solo group or a
      // one-member channel created on another device, so it is shown, not hidden.
      serverListedGroupIds.add(conv.id);
      if (isRemoteTopicId(conv.topicId)) serverListedGroupTopics.add(conv.topicId);
      const resolvedFallback = fallbackGroupName(conv.members, accountId);
      const targetGroupId = existing ? existing.id : conv.id;
      if (conv.messageCount !== undefined || conv.lastMessageAt !== undefined) {
        nextActivity.set(`group:${targetGroupId}`, {
          messageCount: conv.messageCount ?? 0,
          lastMessageAt: conv.lastMessageAt ?? null,
        });
      }
      let serverAvatar: string | null | undefined =
        conv.avatar === undefined
          ? undefined
          : conv.avatar === null
            ? null
            : isValidGroupAvatarDataUrl(conv.avatar)
              ? conv.avatar
              : undefined;
      if (conv.avatarHash === null) serverAvatar = null;
      else if (typeof conv.avatarHash === "string") serverAvatar = resolvedAvatars.get(conv.id);
      const avatarChangedDuringSync =
        (avatarRevisionByGroup.get(targetGroupId) ?? 0) > avatarRevisionAtStart;
      if (avatarChangedDuringSync) serverAvatar = undefined;

      // Remember accounts that disappeared from the member list, and ignore any pending
      // invite for them that predates the removal.
      const removedMembers: Record<string, string[]> = { ...(existing?.removedMembers ?? {}) };
      if (existing) {
        for (const previous of existing.members) {
          if (conv.members.includes(previous)) continue;
          const blocked = new Set(removedMembers[previous] ?? []);
          for (const item of serverPendingByGroup.get(targetGroupId) ?? []) {
            if (item.accountId === previous) blocked.add(item.invitedAt);
          }
          for (const item of readPendingGroupMembers(accountId, targetGroupId)) {
            if (item.accountId === previous) blocked.add(item.invitedAt);
          }
          for (const item of conv.pendingMembers ?? []) {
            if (item?.account === previous) blocked.add(item.createdAt);
          }
          removedMembers[previous] = [...blocked];
          removePendingGroupMember(accountId, targetGroupId, previous);
        }
      }
      const removedChanged =
        JSON.stringify(removedMembers) !== JSON.stringify(existing?.removedMembers ?? {});

      const callerManagesPending = conv.role === "owner" || conv.role === "admin";
      if (Array.isArray(conv.pendingMembers)) {
        const normalizedPending: PendingGroupMember[] = callerManagesPending
          ? conv.pendingMembers
              .filter(
                (item) =>
                  item &&
                  typeof item.account === "string" &&
                  parseAccountId(item.account).ok &&
                  !conv.members.includes(item.account) &&
                  !(removedMembers[item.account] ?? []).includes(item.createdAt),
              )
              .map((item) => ({
                accountId: item.account,
                invitedAt: item.createdAt,
                invitedBy: item.invitedBy,
              }))
          : [];
        nextServerPending.set(targetGroupId, normalizedPending);
        // Ignore blocked server entries entirely, including any local copy of them.
        for (const item of readPendingGroupMembers(accountId, targetGroupId)) {
          if (
            (removedMembers[item.accountId] ?? []).includes(item.invitedAt) ||
            (!callerManagesPending && !item.localOnly)
          ) {
            removePendingGroupMember(accountId, targetGroupId, item.accountId);
          }
        }
        const { toSyncUp } = reconcileLocalPendingGroupMembers(
          accountId,
          targetGroupId,
          normalizedPending,
          conv.members,
        );
        if (callerManagesPending) {
          for (const pendingAccount of toSyncUp) {
            pendingSyncUploads.push({ groupId: targetGroupId, account: pendingAccount });
          }
        }
      }
      if (existing) {
        // Refresh authoritative server members, role, name, and avatar.
        const sameMembers =
          existing.members.length === conv.members.length &&
          existing.members.every((member, idx) => member === conv.members[idx]);
        const next: GroupRecord = {
          ...existing,
          role: conv.role,
          members: [...conv.members],
          serverId: conv.serverId ?? existing.serverId,
          isAnnouncement: conv.isAnnouncement ?? existing.isAnnouncement,
        };
        // Explicit null: the server says this is a standalone group now (for example, its
        // owner voluntarily left the community). An omitted field keeps the local value.
        if (conv.serverId === null) {
          delete next.serverId;
          delete next.channelId;
          if (next.kind === "channel" && !next.isAnnouncement) next.kind = "group";
        }
        if (Object.keys(removedMembers).length > 0) next.removedMembers = removedMembers;
        if (existing.pendingName !== undefined && serverValue !== existing.pendingName) {
          // A rename made on this device wins until the server list reflects it.
          next.name = existing.pendingName;
        } else {
          const pendingConfirmed = existing.pendingName !== undefined;
          delete next.pendingName;
          next.lastServerName = serverValue;
          if (
            serverName &&
            (pendingConfirmed ||
              existing.lastServerName === undefined ||
              existing.lastServerName !== serverName)
          ) {
            next.name = displayedServerName;
            replaceGroupSettingsName(accountId, existing.id, displayedServerName);
          } else if (!serverName && isPlaceholderGroupName(existing.name, conv.topicId)) {
            next.name = resolvedFallback;
          }
        }
        if (serverAvatar !== undefined) {
          const avatarConfirmed = existing.pendingAvatar !== undefined;
          delete next.pendingAvatar;
          next.lastServerAvatar = serverAvatar;
          if (
            avatarConfirmed ||
            (existing.lastServerAvatar === undefined && serverAvatar !== null) ||
            (existing.lastServerAvatar !== undefined && existing.lastServerAvatar !== serverAvatar)
          ) {
            replaceGroupSettingsAvatar(accountId, existing.id, serverAvatar);
          }
        }
        const trackingChanged =
          removedChanged ||
          existing.role !== next.role ||
          existing.serverId !== next.serverId ||
          existing.kind !== next.kind ||
          existing.channelId !== next.channelId ||
          existing.isAnnouncement !== next.isAnnouncement ||
          !Object.prototype.hasOwnProperty.call(existing, "lastServerName") ||
          next.lastServerName !== existing.lastServerName ||
          next.pendingName !== existing.pendingName ||
          next.lastServerAvatar !== existing.lastServerAvatar ||
          next.pendingAvatar !== existing.pendingAvatar;
        if (!sameMembers || next.name !== existing.name || trackingChanged) {
          groups.set(existing.id, next);
          changed = true;
        }
        continue;
      }
      const owner =
        conv.role === "owner"
          ? accountId
          : (conv.members.find((member) => member !== accountId) ?? accountId);
      const record: GroupRecord = {
        id: conv.id,
        name: displayedServerName || resolvedFallback,
        topicId: conv.topicId,
        owner,
        role: conv.role,
        members: [...conv.members],
        kind:
          conv.kind === "channel" && (conv.serverId !== null || conv.isAnnouncement)
            ? "channel"
            : "group",
        ...(conv.serverId ? { serverId: conv.serverId } : {}),
        ...(conv.isAnnouncement ? { isAnnouncement: true } : {}),
        lastServerName: serverValue,
        ...(serverAvatar !== undefined ? { lastServerAvatar: serverAvatar } : {}),
      };
      if (serverName) replaceGroupSettingsName(accountId, record.id, displayedServerName);
      if (serverAvatar !== undefined && serverAvatar !== null) {
        replaceGroupSettingsAvatar(accountId, record.id, serverAvatar);
      }
      groups.set(record.id, record);
      changed = true;
    }

    // Clear stale community entries too, including when this device missed the detach event.
    const cachedCommunityGroups = new Set(
      listServers(accountId).flatMap((community) => (community.groups ?? []).map((g) => g.id)),
    );
    const standaloneGroups: Array<{ id: string; localId?: string; topicId: string }> = [];
    for (const conv of memberConversations) {
      if (conv.kind === "dm" || conv.serverId !== null) continue;
      const group = [...groups.values()].find(
        (g) => g.id === conv.id || g.topicId === conv.topicId,
      );
      if (
        group &&
        !group.serverId &&
        (cachedCommunityGroups.has(conv.id) || cachedCommunityGroups.has(group.id))
      ) {
        standaloneGroups.push({ id: conv.id, localId: group.id, topicId: conv.topicId });
      }
    }
    removeDetachedCommunityEntries(accountId, standaloneGroups);

    // Reconcile cached groups & channels: purge any remote entry the server no longer lists,
    // or any record lacking caller membership.
    for (const [id, group] of [...groups.entries()]) {
      const notMember = !isAccountMember(group.members, accountId);
      const removedOnServer =
        isRemoteTopicId(group.topicId) &&
        !serverListedGroupIds.has(group.id) &&
        !serverListedGroupTopics.has(group.topicId);
      if (!notMember && !removedOnServer) continue;
      if (group.topicId) {
        dropTopicReceipts([group.topicId]);
        topicConversationIds.delete(group.topicId);
        topicHeadSeq.delete(group.topicId);
      }
      groups.delete(id);
      nextServerPending.delete(id);
      clearPendingGroupForAccount(accountId, id);
      const groupKey = `group:${id}`;
      threads.delete(groupKey);
      if (groupKey in cachedBubbles) {
        delete cachedBubbles[groupKey];
        bubblesChanged = true;
      }
      changed = true;
    }

    if (isStale(epoch, accountId) || apiSession !== api) return false;
    serverPendingByGroup.clear();
    serverPendingKnownGroups.clear();
    for (const [groupId, list] of nextServerPending.entries()) {
      serverPendingKnownGroups.add(groupId);
      if (list.length > 0) serverPendingByGroup.set(groupId, list);
    }
    threadActivity.clear();
    for (const [key, value] of nextActivity.entries()) {
      threadActivity.set(key, value);
    }
    emitThreadActivity();
    if (bubblesChanged) {
      writeAccountJson(BUBBLE_KEY, accountId, cachedBubbles);
    }
    if (changed) {
      persistGroups(accountId);
      // Stop WebSocket delivery for conversations this account can no longer access.
      topicSync?.update(watchedTopics());
    } else if (serverPendingByGroup.size > 0) emitGroups();

    if (restoredDetached.length > 0) {
      const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
      const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
      await mapBounded(
        restoredDetached,
        RESTORE_CONCURRENCY,
        async ({ groupId, topicId, thread }) => {
          const key = "group:" + groupId;
          const valid = () =>
            !isStale(epoch, accountId) &&
            apiSession === api &&
            startedAtDetach === detachRevision &&
            groups.get(groupId)?.topicId === topicId &&
            !threads.has(key);
          if (!valid()) return;
          const mls = thread?.mls ?? (await restoreThread(topicId));
          if (!valid()) return;
          threads.set(key, {
            topicId,
            mls,
            cursor: thread?.cursor ?? cursors[topicId] ?? 0,
            startedAt: thread?.startedAt ?? starts[topicId] ?? nowConsensusTimestamp(),
          });
        },
      );
      if (isStale(epoch, accountId) || apiSession !== api) return false;
      topicSync?.update(watchedTopics());
      emitThreadPeers(accountId);
    }

    // Push any local-only offline pending invites up to the server now that we're online.
    for (const item of pendingSyncUploads) {
      if (isStale(epoch, accountId) || apiSession !== api) return false;
      try {
        const res = await explicitApiClient(api).conversationsPendingAdd(item.groupId, {
          account: item.account,
        });
        if (isStale(epoch, accountId) || apiSession !== api) return false;
        markPendingGroupMemberSynced(
          accountId,
          item.groupId,
          item.account,
          res.invitedBy,
          res.createdAt,
        );
        const existingList = serverPendingByGroup.get(item.groupId) ?? [];
        if (!existingList.some((entry) => entry.accountId === item.account)) {
          serverPendingByGroup.set(item.groupId, [
            ...existingList,
            { accountId: item.account, invitedAt: res.createdAt, invitedBy: res.invitedBy },
          ]);
        }
        emitGroups();
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 409 || cause.status === 400 || cause.status === 403)) {
          removePendingGroupMember(accountId, item.groupId, item.account);
          emitGroups();
        }
        // Network/offline errors keep localOnly: true for the next sync.
      }
    }
    return true;
  }

  async function refreshFriendRequestsForEpoch(
    epoch: number,
    accountId: string,
    api: GramApiSession | null,
    interactive = true,
  ): Promise<FriendRequestsListResponse> {
    if (!api) return EMPTY_FRIEND_REQUESTS;
    const listed = interactive
      ? await api.client.friendRequestsList()
      : await passiveClientCall<FriendRequestsListResponse>(api, "friendRequestsList");
    if (isStale(epoch, accountId) || apiSession !== api) {
      return EMPTY_FRIEND_REQUESTS;
    }
    emitFriendRequests(listed);
    return listed;
  }
  let openingSelf: Promise<{ topicId: string | null; status: string }> | null = null;

  function directoryStorageKey(accountId: string): string {
    return `${DIR_TOPIC_KEY}:${accountId}:${apiUrl ?? "local"}`;
  }

  function rememberDirectoryTopic(topic: string | null | undefined): void {
    if (!topic) return;
    const parsed = parseAccountId(topic);
    if (!parsed.ok) return;
    activeDirectoryTopic = parsed.accountId;
    if (session) localStorage.setItem(directoryStorageKey(session.accountId), parsed.accountId);
  }

  function restoreDirectoryTopic(accountId: string): void {
    if (activeDirectoryTopic) return;
    const stored = localStorage.getItem(directoryStorageKey(accountId));
    if (stored) rememberDirectoryTopic(stored);
  }

  function notifyRealtime(): void {
    for (const listener of realtimeListeners) listener();
  }

  function requireSession(): HederaWalletSession {
    if (!session) throw new Error("Connect a Hedera wallet first.");
    return session;
  }

  function requireEngine(): MlsEngine {
    if (!engine) throw new Error("Messaging is not ready yet.");
    return engine;
  }

  function requireApi(): GramApiSession {
    if (!apiSession) throw new Error(MISSING_API_NOTICE);
    return apiSession;
  }

  function assertLocalDeviceActive(): void {
    const current = requireSession();
    const deviceId = engine?.device.deviceId;
    if (deviceId && revoked.has(`${current.accountId}/${deviceId}`)) {
      throw new Error("This device was revoked. Reload Gram and link a new device.");
    }
  }

  const conversationVersions = new Map<string, number>();
  const conversationResetGenerations = new Map<string, unknown>();
  const observedConversations = new Map<string, Set<string>>();
  const conversationWrites = new Map<string, Set<Promise<void>>>();
  const conversationStateOwners = new WeakMap<object, { accountId: string; version: number }>();

  function observeConversation(accountId: string, topicId: string): void {
    let topics = observedConversations.get(accountId);
    if (!topics) {
      topics = new Set<string>();
      observedConversations.set(accountId, topics);
    }
    topics.add(topicId);
  }

  function conversationTopics(accountId: string): string[] {
    const topics = new Set<string>(observedConversations.get(accountId) ?? []);
    const add = (topic: unknown) => {
      if (typeof topic === "string" && topic && topic !== "device") topics.add(topic);
    };
    add("self:" + accountId);
    try {
      const saved = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
      if (saved && typeof saved === "object") Object.values(saved).forEach(add);
      const savedGroups = readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, []);
      if (Array.isArray(savedGroups)) savedGroups.forEach((group) => add(group?.topicId));
      for (const key of [CURSOR_KEY, THREAD_START_KEY]) {
        const values = readAccountJson<Record<string, unknown>>(key, accountId, {});
        if (values && typeof values === "object") Object.keys(values).forEach(add);
      }
    } catch {
      // IndexedDB enumerates all stored conversations independently of local metadata.
    }
    if (session?.accountId === accountId) {
      for (const thread of threads.values()) add(thread.topicId);
      for (const detached of pendingDetached.values()) {
        for (const thread of detached.threads.values()) add(thread.topicId);
      }
      for (const group of groups.values()) add(group.topicId);
    }
    return [...topics].filter((topic) => topic !== "device");
  }

  async function finishConversationCleanup(accountId: string, deviceId: string): Promise<void> {
    let pending = pendingConversationCleanups.get(accountId);
    if (!pending) {
      try {
        const raw = localStorage.getItem("gram-device-reset-cleanup:" + accountId);
        if (raw) pending = JSON.parse(raw) as { deviceId: string; topics: string[] };
      } catch {
        throw new Error("Couldn't read the previous device reset cleanup.");
      }
    }
    if (!pending || pending.deviceId !== deviceId) return;
    await Promise.allSettled([...(conversationWrites.get(accountId) ?? [])]);
    for (const topic of pending.topics) {
      if (topic === "device") continue;
      const conversation = keyStoreFor(accountId + ":" + topic);
      await conversation.del("mls-state");
      await conversation.del("mls-wrap-key");
    }
    pendingConversationCleanups.delete(accountId);
    try {
      localStorage.removeItem("gram-device-reset-cleanup:" + accountId);
    } catch {
      // The in-memory marker is cleared.
    }
  }

  function discardConversationMemory(accountId: string): void {
    conversationVersions.set(accountId, (conversationVersions.get(accountId) ?? 0) + 1);
    if (session?.accountId !== accountId) return;
    for (const thread of threads.values()) {
      if (thread.mls) conversationStateOwners.set(thread.mls, { accountId, version: -1 });
    }
    for (const detached of pendingDetached.values()) {
      for (const thread of detached.threads.values()) {
        if (thread.mls) conversationStateOwners.set(thread.mls, { accountId, version: -1 });
      }
    }
    for (const [key, thread] of threads) threads.set(key, { ...thread, mls: null });
    pendingDetached.clear();
  }

  async function persistThread(peer: string, thread: ThreadState): Promise<void> {
    if (!thread.mls || !session) return;
    const accountId = session.accountId;
    const mls = thread.mls;
    const topicId = thread.topicId;
    observeConversation(accountId, topicId);
    const version = conversationVersions.get(accountId) ?? 0;
    let owner = conversationStateOwners.get(mls);
    if (!owner) {
      owner = { accountId, version };
      conversationStateOwners.set(mls, owner);
    }
    if (owner.accountId === accountId && owner.version !== version) return;
    const store = keyStoreFor(accountId + ":" + topicId) as DeviceKeyStore;
    let stale = false;
    const current = () => (conversationVersions.get(accountId) ?? 0) === version;
    const operation = (async () => {
      let generation: unknown;
      let guarded = false;
      if (store.putConversationBytes && store.readConversationReset) {
        if (!conversationResetGenerations.has(accountId)) {
          conversationResetGenerations.set(accountId, await store.readConversationReset());
        }
        generation = conversationResetGenerations.get(accountId);
        guarded = true;
      }
      if (!current()) {
        stale = true;
        return;
      }
      const guardedStore: DeviceKeyStore = {
        get: (key) => store.get(key),
        getKey: (key) => store.getKey(key),
        del: (key) => store.del(key),
        put: async (key, value) => {
          if (!current()) {
            stale = true;
            return;
          }
          if (guarded) {
            if (!(await store.putConversationBytes!(key, value, generation))) stale = true;
          } else {
            await store.put(key, value);
          }
        },
        putKey: async (key, value) => {
          if (!current()) {
            stale = true;
            return false;
          }
          if (guarded && store.putConversationKey) {
            return store.putConversationKey(key, value, generation);
          }
          return store.putKey(key, value);
        },
      };
      await exportWrappedState(guardedStore, mls);
    })();
    let writes = conversationWrites.get(accountId);
    if (!writes) {
      writes = new Set();
      conversationWrites.set(accountId, writes);
    }
    const tracked = operation.catch(() => undefined);
    writes.add(tracked);
    try {
      try {
        await operation;
      } catch (cause) {
        if (!stale) throw cause;
      }
    } finally {
      writes.delete(tracked);
    }
    if (stale || !current()) return;
    const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
    cursors[thread.topicId] = thread.cursor;
    writeAccountJson(CURSOR_KEY, accountId, cursors);
    if (thread.pendingCommit !== undefined) {
      await persistPendingCommit(accountId, thread.topicId, thread.pendingCommit);
    }
    void peer;
  }

  const PENDING_COMMIT_TTL_MS = 60_000;

  function isPendingCommitExpired(pending: { createdAt: number }, now = Date.now()): boolean {
    return (
      !Number.isFinite(pending.createdAt) ||
      pending.createdAt > now + 5_000 ||
      now - pending.createdAt >= PENDING_COMMIT_TTL_MS
    );
  }

  function pendingStateMatchesThread(
    threadMls: ClientState | null,
    pendingState: ClientState,
    baseEpoch: bigint,
  ): boolean {
    if (!threadMls) return false;
    if (!sameGroupId(pendingState, threadMls)) return false;
    if (pendingState.groupContext.epoch !== baseEpoch + 1n) return false;
    if (baseEpoch !== threadMls.groupContext.epoch) return false;
    return true;
  }

  async function persistPendingCommit(
    accountId: string,
    topicId: string,
    pending: PendingCommitRecord | null,
  ): Promise<void> {
    const metaMap = readAccountJson<Record<string, StoredPendingCommitMeta>>(
      PENDING_COMMIT_KEY,
      accountId,
      {},
    );
    const pendingStore = keyStoreFor(accountId + ":" + topicId + ":pending") as DeviceKeyStore;
    if (!pending) {
      if (metaMap[topicId]) {
        delete metaMap[topicId];
        writeAccountJson(PENDING_COMMIT_KEY, accountId, metaMap);
      }
      await pendingStore.del("state").catch(() => undefined);
      return;
    }
    await exportWrappedState(pendingStore, pending.state);
    metaMap[topicId] = {
      postedSeq: pending.postedSeq,
      baseEpoch: pending.baseEpoch.toString(),
      createdAt: pending.createdAt,
      commitB64: encodeBase64Url(pending.commitEnvelope),
      ...(pending.welcomePayload ? { welcomeB64: encodeBase64Url(pending.welcomePayload) } : {}),
      inboxes: pending.inboxes,
    };
    writeAccountJson(PENDING_COMMIT_KEY, accountId, metaMap);
  }

  async function ensurePendingCommitRestored(
    accountId: string,
    thread: ThreadState,
  ): Promise<void> {
    if (thread.pendingCommit !== undefined) return;
    const metaMap = readAccountJson<Record<string, StoredPendingCommitMeta>>(
      PENDING_COMMIT_KEY,
      accountId,
      {},
    );
    const meta = metaMap[thread.topicId];
    if (!meta) {
      thread.pendingCommit = null;
      return;
    }
    const discard = async () => {
      thread.pendingCommit = null;
      await persistPendingCommit(accountId, thread.topicId, null);
    };
    const validInboxes =
      Array.isArray(meta.inboxes) &&
      meta.inboxes.every((x) => typeof x === "string" && /^\d+\.\d+\.\d+$/.test(x));
    if (
      !Number.isSafeInteger(meta.postedSeq) ||
      meta.postedSeq <= 0 ||
      typeof meta.baseEpoch !== "string" ||
      typeof meta.commitB64 !== "string" ||
      !validInboxes ||
      !Number.isFinite(meta.createdAt) ||
      meta.createdAt > Date.now() + 5_000
    ) {
      await discard();
      return;
    }
    const commitEnvelope = decodeBase64Url(meta.commitB64);
    if (!commitEnvelope || commitEnvelope.length === 0) {
      await discard();
      return;
    }
    const pendingStore = keyStoreFor(accountId + ":" + thread.topicId + ":pending");
    try {
      const baseEpoch = BigInt(meta.baseEpoch);
      if (baseEpoch < 0n) {
        await discard();
        return;
      }
      const state = await importWrappedState(pendingStore);
      // Bind plaintext localStorage metadata to the AES-GCM wrapped MLS state.
      if (!pendingStateMatchesThread(thread.mls, state, baseEpoch)) {
        await discard();
        return;
      }
      const welcomePayload = meta.welcomeB64 ? decodeBase64Url(meta.welcomeB64) ?? undefined : undefined;
      thread.pendingCommit = {
        postedSeq: meta.postedSeq,
        baseEpoch,
        createdAt: meta.createdAt,
        state,
        commitEnvelope,
        ...(welcomePayload ? { welcomePayload } : {}),
        inboxes: Array.isArray(meta.inboxes) ? meta.inboxes : [],
      };
    } catch {
      await discard();
    }
  }

  function cachedHistoryFor(accountId: string, peer: string): ChatBubble[] {
    if (peer === accountId) return dropClearedBubbles(accountId, accountId, readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, accountId, []));
    return cachedBubblesFor(accountId, peer).filter((bubble) => !isGroupPhotoBody(bubble.text));
  }

  /** Load saved MLS state for a thread that exists only as a placeholder (mls: null). */
  async function restoreMlsIfMissing(key: string): Promise<void> {
    let thread = threads.get(key);
    if (!session) return;
    if (!thread) {
      // Saved thread not loaded into memory yet (restore still running): load it now
      // so the opened thread does not wait behind the rest of the restore queue.
      const accountId = session.accountId;
      const stored = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
      const topicId = stored[key];
      if (!topicId) return;
      const mls = await restoreThread(topicId);
      if (session?.accountId !== accountId || threads.has(key)) {
        thread = threads.get(key);
        if (!thread || thread.mls) return;
      } else {
        const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
        const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
        threads.set(key, {
          topicId,
          mls,
          cursor: cursors[topicId] ?? 0,
          startedAt: starts[topicId] ?? nowConsensusTimestamp(),
        });
        return;
      }
    }
    if (!thread || thread.mls || !session) return;
    const owner = session.accountId;
    const mls = await restoreThread(thread.topicId);
    if (session?.accountId !== owner) return;
    const current = threads.get(key);
    if (mls && current && !current.mls && current.topicId === thread.topicId) {
      threads.set(key, { ...current, mls });
    }
  }


  /**
   * Server-created solo groups (including community Announcements) are listed
   * without local MLS state. The sole owner/admin can start a one-member MLS
   * group so they can post before anyone else joins. Do not replace MLS state
   * when the topic already has envelopes, and never do this for a non-admin
   * posting to Announcements.
   */
  async function ensureSoloGroupMls(groupId: string): Promise<void> {
    const current = session;
    if (!current || !engine) return;
    const group = groups.get(groupId);
    if (!group || !isAccountMember(group.members, current.accountId)) return;
    const key = `group:${groupId}`;
    await restoreMlsIfMissing(key);
    if (threads.get(key)?.mls) return;
    const members = [...new Set(group.members)];
    if (members.length !== 1 || members[0] !== current.accountId) return;
    if (group.isAnnouncement) {
      const announcementAdmin =
        group.role === "owner" ||
        group.role === "admin" ||
        (group.role === undefined && group.owner === current.accountId);
      if (!announcementAdmin) return;
    }
    const topicId = threads.get(key)?.topicId ?? group.topicId;
    if (!isRemoteTopicId(topicId)) return;
    const epoch = lifecycle;
    let existing: LedgerMessage[];
    try {
      existing = await readTopic(topicId, 0, false);
    } catch {
      return;
    }
    if (isStale(epoch, current.accountId)) return;
    if (existing.length > 0) return;
    if (!engine || threads.get(key)?.mls) return;
    const opened = await engine.createGroup([]);
    if (isStale(epoch, current.accountId) || threads.get(key)?.mls) return;
    const previous = threads.get(key);
    const thread = {
      topicId,
      mls: opened.state,
      cursor: previous?.cursor ?? 0,
      startedAt: previous?.startedAt ?? nowConsensusTimestamp(),
    };
    threads.set(key, thread);
    await persistThread(key, thread);
  }

  async function restoreThread(topicId: string): Promise<ClientState | null> {
    if (!session) return null;
    const accountId = session.accountId;
    const version = conversationVersions.get(accountId) ?? 0;
    observeConversation(accountId, topicId);
    const store = keyStoreFor(accountId + ":" + topicId);
    try {
      const state = await importWrappedState(store);
      if ((conversationVersions.get(accountId) ?? 0) !== version) return null;
      conversationStateOwners.set(state, { accountId, version });
      return state;
    } catch {
      return null;
    }
  }

  function resetDirectoryState(): void {
    directoryCursor = 0;
    bindings.length = 0;
    revoked.clear();
    activeDevices.clear();
    deviceLabels.clear();
    keyPackageMissUntil.clear();
    deferredPolicyMisses.clear();
    deferredGapMisses.clear();
    outOfSyncThreads.clear();
  }

  function hasUndecryptableFor(accountId: string, threadKey: string): boolean {
    const map = readAccountJson<Record<string, boolean>>(UNDECRYPTABLE_KEY, accountId, {});
    return Boolean(map[threadKey]);
  }

  function markThreadUndecryptable(accountId: string, threadKey: string): void {
    const map = readAccountJson<Record<string, boolean>>(UNDECRYPTABLE_KEY, accountId, {});
    if (map[threadKey]) return;
    map[threadKey] = true;
    writeAccountJson(UNDECRYPTABLE_KEY, accountId, map);
  }

  const KEYPACKAGE_MISS_COOLDOWN_MS = 30_000;
  const keyPackageMissUntil = new Map<string, number>();
  const deferredPolicyMisses = new Map<string, { refreshes: number; lastRefreshAt: number; firstSeenAt: number }>();
  const deferredGapMisses = new Map<string, { reloads: number; firstSeenAt: number }>();
  const outOfSyncThreads = new Set<string>();
  const REVOCATION_REFRESH_COOLDOWN_MS = 1_000;
  const REVOCATION_DEFER_WINDOW_MS = 30_000;
  const REVOCATION_DEFER_MIN_REFRESHES = 2;
  const GAP_DEFER_WINDOW_MS = 30_000;
  const GAP_DEFER_MIN_RELOADS = 2;
  const RELAY_ORDER_BACKOFF_MS = [0, 100, 200, 400, 800, 1000, 1000] as const;

  function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function loadParkedRevocations(accountId: string, topicId: string): ParkedRevocationCommit[] {
    const all = readAccountJson<Record<string, ParkedRevocationCommit[]>>(
      PARKED_REVOCATION_KEY,
      accountId,
      {},
    );
    const raw = all[topicId];
    if (!Array.isArray(raw)) return [];
    const valid: ParkedRevocationCommit[] = [];
    for (const item of raw) {
      if (
        !item ||
        typeof item.epoch !== "string" ||
        !Number.isSafeInteger(item.firstSeq) ||
        item.firstSeq <= 0 ||
        !Number.isSafeInteger(item.lastSeq) ||
        item.lastSeq < item.firstSeq ||
        typeof item.consensusTimestamp !== "string" ||
        typeof item.payloadB64 !== "string" ||
        item.payloadB64.length === 0 ||
        !Array.isArray(item.missingDevices)
      ) {
        continue;
      }
      try {
        if (BigInt(item.epoch) < 0n) continue;
      } catch {
        continue;
      }
      valid.push(item);
    }
    return valid;
  }

  function saveParkedRevocations(
    accountId: string,
    topicId: string,
    entries: ParkedRevocationCommit[],
  ): void {
    const all = readAccountJson<Record<string, ParkedRevocationCommit[]>>(
      PARKED_REVOCATION_KEY,
      accountId,
      {},
    );
    if (entries.length === 0) {
      if (topicId in all) {
        delete all[topicId];
        writeAccountJson(PARKED_REVOCATION_KEY, accountId, all);
      }
      return;
    }
    const sorted = [...entries].sort((a, b) => a.lastSeq - b.lastSeq);
    all[topicId] = sorted.slice(-MAX_PARKED_REVOCATIONS_PER_TOPIC);
    writeAccountJson(PARKED_REVOCATION_KEY, accountId, all);
  }

  function parkRevocationCommit(
    accountId: string,
    topicId: string,
    epoch: bigint,
    message: LedgerMessage,
    missingDevices: string[],
  ): void {
    const entries = loadParkedRevocations(accountId, topicId);
    const epochStr = epoch.toString();
    const filtered = entries.filter(
      (e) => !(e.epoch === epochStr && e.lastSeq === message.lastSeq),
    );
    filtered.push({
      epoch: epochStr,
      firstSeq: message.firstSeq,
      lastSeq: message.lastSeq,
      consensusTimestamp: message.consensusTimestamp,
      payloadB64: encodeBase64Url(message.payload),
      missingDevices: [...missingDevices],
    });
    saveParkedRevocations(accountId, topicId, filtered);
  }

  /**
   * Re-evaluates durably parked MISSING_REVOCATION commits for `thread` at its current epoch.
   * When a late revocation arrives in the directory, applies the commit, rewinds `thread.cursor`
   * to `parked.lastSeq` so any post-commit messages are re-fetched and decrypted, and persists.
   */
  async function retryParkedRevocationCommits(
    accountId: string,
    threadKey: string,
    thread: ThreadState,
    mls: MlsEngine,
    stale: () => boolean,
  ): Promise<ChatBubble[]> {
    if (!thread.mls || !isRemoteTopicId(thread.topicId)) return [];
    let entries = loadParkedRevocations(accountId, thread.topicId);
    if (entries.length === 0) return [];
    for (const entry of entries) {
      for (const devKey of entry.missingDevices) {
        const acct = devKey.split("/")[0];
        if (acct) watchedAccounts.add(acct);
      }
    }
    const emitted: ChatBubble[] = [];
    let appliedAny = false;
    let listChanged = false;

    for (let pass = 0; pass < MAX_PARKED_REVOCATIONS_PER_TOPIC && thread.mls; pass += 1) {
      if (stale()) break;
      const currentEpoch = thread.mls.groupContext.epoch;
      const pruned = entries.filter((e) => BigInt(e.epoch) >= currentEpoch);
      if (pruned.length !== entries.length) {
        entries = pruned;
        listChanged = true;
      }
      const candidates = entries
        .filter((e) => BigInt(e.epoch) === currentEpoch)
        .sort((a, b) => a.lastSeq - b.lastSeq);
      if (candidates.length === 0) break;

      let advancedThisPass = false;
      for (const candidate of candidates) {
        if (stale() || !thread.mls) break;
        const payload = decodeBase64Url(candidate.payloadB64);
        if (!payload || payload.length === 0) {
          entries = entries.filter((e) => e !== candidate);
          listChanged = true;
          continue;
        }
        const parkedMsg: LedgerMessage = {
          topicId: thread.topicId,
          firstSeq: candidate.firstSeq,
          lastSeq: candidate.lastSeq,
          consensusTimestamp: candidate.consensusTimestamp,
          payload,
        };
        try {
          const decoded = await mls.decryptApp(
            thread.mls,
            thread.topicId,
            parkedMsg,
            commitPolicyFor(threadKey),
          );
          if (stale()) break;
          thread.mls = decoded.state;
          thread.cursor = Math.min(thread.cursor, candidate.lastSeq);
          if (
            thread.pendingCommit &&
            thread.mls.groupContext.epoch > thread.pendingCommit.baseEpoch
          ) {
            thread.pendingCommit = null;
          }
          if (decoded.membershipChange) {
            emitted.push(
              ...membershipChangeBubbles(
                thread.topicId,
                parkedMsg,
                decoded.sender,
                decoded.membershipChange,
              ),
            );
          }
          entries = entries.filter((e) => BigInt(e.epoch) > currentEpoch);
          listChanged = true;
          appliedAny = true;
          advancedThisPass = true;
          break;
        } catch (cause) {
          if (cause instanceof MlsPolicyError && cause.code === "MISSING_REVOCATION") {
            continue;
          }
          // Permanently invalid or unapplicable at this epoch: drop from retry queue.
          entries = entries.filter((e) => e !== candidate);
          listChanged = true;
        }
      }
      if (!advancedThisPass) break;
    }

    if (listChanged) {
      saveParkedRevocations(accountId, thread.topicId, entries);
    }
    if (appliedAny && !stale()) {
      await persistThread(threadKey, thread);
    }
    return emitted;
  }

  function isSequenceGap(cursor: number, message: LedgerMessage): boolean {
    return cursor > 0 && message.firstSeq > cursor + 1;
  }

  function isNoopEnvelope(payload: Uint8Array): boolean {
    const env = decodeEnvelope(payload);
    return !env || (env.kind !== EnvelopeKind.MLS_COMMIT && env.kind !== EnvelopeKind.MLS_APP);
  }

  function isFutureEpochSequenceGap(
    cursor: number,
    state: ClientState | null,
    message: LedgerMessage,
  ): boolean {
    if (!state || !isSequenceGap(cursor, message)) return false;
    const peek = peekPrivateMessageEpoch(message.payload);
    if (!peek) return false;
    if (!bytesEqual(peek.groupId, state.groupContext.groupId)) return false;
    return peek.epoch > state.groupContext.epoch;
  }

  /**
   * R4-F2: Never advance cursor past a real future-epoch sequence gap (skipping causes a
   * permanent fork). Always returns true on a future-epoch gap so the caller stalls before
   * the gap and backfills; once the gap persists past the stall window, marks the thread
   * out-of-sync so the UI surfaces "out of sync, resyncing".
   */
  function handleSequenceGap(
    accountId: string,
    threadKey: string,
    cursor: number,
    state: ClientState | null,
    message: LedgerMessage,
  ): boolean {
    if (!state || !isSequenceGap(cursor, message)) return false;
    const gapKey = `${threadKey}:${message.lastSeq}`;
    const prev = deferredGapMisses.get(gapKey);
    const now = Date.now();
    const reloads = (prev?.reloads ?? 0) + 1;
    const firstSeenAt = prev?.firstSeenAt ?? now;
    deferredGapMisses.set(gapKey, { reloads, firstSeenAt });
    if (reloads >= GAP_DEFER_MIN_RELOADS && now - firstSeenAt >= GAP_DEFER_WINDOW_MS) {
      outOfSyncThreads.add(`${accountId}:${threadKey}`);
      markThreadUndecryptable(accountId, threadKey);
    }
    return true;
  }

  function clearThreadOutOfSync(accountId: string, threadKey: string): void {
    outOfSyncThreads.delete(`${accountId}:${threadKey}`);
    for (const key of deferredGapMisses.keys()) {
      if (key.startsWith(`${threadKey}:`)) deferredGapMisses.delete(key);
    }
  }

  function commitPolicyFor(threadKey: string): CommitPolicy {
    // Admins/owner are derived solely from shared MLS groupContext POLICY_EXTENSION (0xff01).
    return { isDm: !threadKey.startsWith("group:"), revoked };
  }

  function hasActivePeerLeaf(state: ClientState, peer: string): boolean {
    for (const key of devicesInState(state)) {
      if (key.startsWith(`${peer}/`) && !revoked.has(key)) return true;
    }
    return false;
  }

  function membershipChangeBubbles(
    topicId: string,
    message: LedgerMessage,
    sender: string | null,
    change: MlsMembershipChange,
  ): ChatBubble[] {
    const bubbles: ChatBubble[] = [];
    if (change.addedAccounts.length > 0) {
      const actor = sender ?? change.addedAccounts[0]!;
      const text = `${actor} added ${change.addedAccounts.join(", ")} to the group`;
      bubbles.push({
        id: `sys-member-add-${topicId}-${message.lastSeq}`,
        from: actor,
        text,
        consensusTimestamp: message.consensusTimestamp,
        sequence: message.lastSeq,
        topicId,
        systemEvent: { kind: "group-member-added", actor, text },
      });
    }
    if (change.removedAccounts.length > 0) {
      const selfLeave =
        change.removedAccounts.length === 1 &&
        sender !== null &&
        change.removedAccounts[0] === sender;
      const actor = sender ?? change.removedAccounts[0]!;
      const kind = selfLeave ? "group-member-left" : "group-member-removed";
      const text = selfLeave
        ? `${actor} left the group`
        : `${actor} removed ${change.removedAccounts.join(", ")} from the group`;
      bubbles.push({
        id: `sys-member-remove-${topicId}-${message.lastSeq}`,
        from: actor,
        text,
        consensusTimestamp: message.consensusTimestamp,
        sequence: message.lastSeq,
        topicId,
        systemEvent: { kind, actor, text },
      });
    }
    return bubbles;
  }

  async function deliverPendingWelcomes(
    pending: PendingCommitRecord,
    explicit: boolean,
    stale: () => boolean,
  ): Promise<void> {
    if (!pending.welcomePayload || pending.inboxes.length === 0) return;
    for (const inbox of new Set(pending.inboxes)) {
      if (stale()) return;
      try {
        await submitEnvelope(inbox, pending.welcomePayload, explicit);
      } catch {
        // Best-effort per inbox so one failed delivery does not abort others.
      }
    }
  }

  /**
   * Resolves a persisted `thread.pendingCommit` as topic messages arrive:
   * - Clears if TTL expired or `message.lastSeq > pending.postedSeq` (relay dropped postedSeq).
   * - At `message.lastSeq === pending.postedSeq`: validates groupId, epoch === baseEpoch + 1n,
   *   and exact commit envelope bytes before adopting `pending.state` and sending Welcomes.
   */
  async function resolvePendingCommitAtMessage(
    accountId: string,
    threadKey: string,
    thread: ThreadState,
    message: LedgerMessage,
    explicit: boolean,
    stale: () => boolean,
  ): Promise<boolean> {
    const pending = thread.pendingCommit;
    if (!pending) return false;
    if (message.lastSeq !== pending.postedSeq) {
      if (message.lastSeq > pending.postedSeq) {
        // Posted sequence was skipped/dropped by the relay: clear so sending never deadlocks.
        thread.pendingCommit = null;
        await persistPendingCommit(accountId, thread.topicId, null);
      }
      return false;
    }
    // Exact postedSeq match: adopt if binding & commit bytes match, even if read after the 60s TTL (Issue 9).
    const validBinding =
      pendingStateMatchesThread(thread.mls, pending.state, pending.baseEpoch) &&
      bytesEqual(message.payload, pending.commitEnvelope);
    if (validBinding) {
      thread.mls = pending.state;
      thread.cursor = Math.max(thread.cursor, pending.postedSeq);
      thread.pendingCommit = null;
      await persistThread(threadKey, thread);
      if (stale()) return true;
      await deliverPendingWelcomes(pending, explicit, stale);
      return true;
    }
    // Another commit won or payload at postedSeq is not ours: discard pending.
    thread.pendingCommit = null;
    await persistPendingCommit(accountId, thread.topicId, null);
    if (bytesEqual(message.payload, pending.commitEnvelope)) {
      // Our own losing commit at postedSeq: skip it and advance cursor.
      thread.cursor = Math.max(thread.cursor, pending.postedSeq);
      return true;
    }
    // Payload at postedSeq belongs to another member (compromised relay lied about lastSeq):
    // let normal receiver processing handle it.
    return false;
  }

  /**
   * Decrypts/processes one envelope with policy enforcement and bounded directory refresh:
   * - On MISSING_REVOCATION: holds until BOTH >= 30s past the commit's consensus timestamp
   *   AND >= 2 fresh syncDirectory(true) calls confirm no revocation, then rejects & advances.
   * - On non-policy MLS_COMMIT failure with missed directory accounts: refreshes once and retries.
   */
  async function decryptWithRevocationRefresh(
    accountId: string,
    mls: MlsEngine,
    threadKey: string,
    thread: ThreadState,
    message: LedgerMessage,
    stale: () => boolean,
  ): Promise<
    | { status: "ok"; decoded: Awaited<ReturnType<MlsEngine["decryptApp"]>> }
    | { status: "defer" }
    | { status: "parked" }
    | { status: "reject" }
  > {
    if (!thread.mls) return { status: "reject" };
    const missKey = `${threadKey}:${message.lastSeq}`;

    // R4-F1 & R4-F3: Bound measures ONLY local wait time since firstSeenAt + >=2 fresh directory reads,
    // never relay-supplied consensusTimestamp or commit age.
    const revocationWindowExpired = (refreshes: number, firstSeenAt: number): boolean => {
      if (refreshes < REVOCATION_DEFER_MIN_REFRESHES) return false;
      return Date.now() - firstSeenAt >= REVOCATION_DEFER_WINDOW_MS;
    };

    const parkAndRelease = (missingDevices: string[]): { status: "parked" } => {
      if (thread.mls) {
        parkRevocationCommit(
          accountId,
          thread.topicId,
          thread.mls.groupContext.epoch,
          message,
          missingDevices,
        );
      }
      deferredPolicyMisses.delete(missKey);
      return { status: "parked" };
    };

    const handlePolicyError = async (
      cause: MlsPolicyError,
    ): Promise<
      | { status: "ok"; decoded: Awaited<ReturnType<MlsEngine["decryptApp"]>> }
      | { status: "defer" }
      | { status: "parked" }
      | { status: "reject" }
    > => {
      if (cause.code !== "MISSING_REVOCATION") {
        deferredPolicyMisses.delete(missKey);
        return { status: "reject" };
      }
      for (const devKey of cause.missingDevices) {
        const acct = devKey.split("/")[0];
        if (acct) watchedAccounts.add(acct);
      }
      const prev = deferredPolicyMisses.get(missKey);
      const now = Date.now();
      const firstSeenAt = prev?.firstSeenAt ?? now;
      if (prev && revocationWindowExpired(prev.refreshes, firstSeenAt)) {
        return parkAndRelease(cause.missingDevices);
      }
      const shouldRefresh =
        !prev || prev.refreshes < 3 || now - prev.lastRefreshAt >= REVOCATION_REFRESH_COOLDOWN_MS;
      if (!shouldRefresh) {
        return { status: "defer" };
      }
      try {
        await syncDirectory(true);
      } catch {
        return { status: "defer" };
      }
      if (stale() || !thread.mls) return { status: "defer" };
      try {
        const decoded = await mls.decryptApp(thread.mls, thread.topicId, message, commitPolicyFor(threadKey));
        deferredPolicyMisses.delete(missKey);
        return { status: "ok", decoded };
      } catch (retryCause) {
        if (!(retryCause instanceof MlsPolicyError)) throw retryCause;
        if (retryCause.code === "MISSING_REVOCATION") {
          const refreshes = (prev?.refreshes ?? 0) + 1;
          if (revocationWindowExpired(refreshes, firstSeenAt)) {
            return parkAndRelease(retryCause.missingDevices);
          }
          deferredPolicyMisses.set(missKey, {
            refreshes,
            lastRefreshAt: Date.now(),
            firstSeenAt,
          });
          return { status: "defer" };
        }
        deferredPolicyMisses.delete(missKey);
        return { status: "reject" };
      }
    };

    // Drain any stale missed-account markers before attempting decryption.
    mls.directory.drainMissedAccounts();
    try {
      const decoded = await mls.decryptApp(thread.mls, thread.topicId, message, commitPolicyFor(threadKey));
      deferredPolicyMisses.delete(missKey);
      return { status: "ok", decoded };
    } catch (cause) {
      if (cause instanceof MlsPolicyError) {
        return handlePolicyError(cause);
      }
      // P114-F5: Only refresh group membership + directory when authService actually reported
      // missing directory account(s), avoiding API amplification on garbage/forged commits.
      const env = decodeEnvelope(message.payload);
      const missed = mls.directory.drainMissedAccounts();
      const peek = env?.kind === EnvelopeKind.MLS_COMMIT ? peekPrivateMessageEpoch(message.payload) : null;
      const sameEpochCommit =
        peek !== null &&
        thread.mls !== null &&
        bytesEqual(peek.groupId, thread.mls.groupContext.groupId) &&
        peek.epoch === thread.mls.groupContext.epoch;
      if (
        env?.kind === EnvelopeKind.MLS_COMMIT &&
        (missed.length > 0 || sameEpochCommit) &&
        !isFutureEpochSequenceGap(thread.cursor, thread.mls, message)
      ) {
        for (const acct of missed) watchedAccounts.add(acct);
        if (missed.length > 0 && threadKey.startsWith("group:") && apiSession) {
          try {
            const listed = await apiSession.client.conversationsList();
            const conv = listed.conversations.find((c) => c.topicId === thread.topicId);
            if (conv?.members) {
              for (const member of conv.members) watchedAccounts.add(member);
            }
          } catch {
            // Best-effort membership discovery; still refresh directory below.
          }
        }
        try {
          await syncDirectory(true);
        } catch {
          // Proceed to throw original error if directory refresh fails.
        }
        if (stale() || !thread.mls) return { status: "defer" };
        try {
          const decoded = await mls.decryptApp(thread.mls, thread.topicId, message, commitPolicyFor(threadKey));
          deferredPolicyMisses.delete(missKey);
          return { status: "ok", decoded };
        } catch (retryCause) {
          if (retryCause instanceof MlsPolicyError) {
            return handlePolicyError(retryCause);
          }
          throw retryCause;
        }
      }
      throw cause;
    }
  }

  async function readTopicPaginated(
    topicId: string,
    afterSeq: number,
    interactive: boolean,
    maxSeqLimit?: number,
  ): Promise<LedgerMessage[]> {
    const collected: LedgerMessage[] = [];
    let pageCursor = afterSeq;
    for (let page = 0; page < 10; page += 1) {
      const batch = await readTopic(topicId, pageCursor, interactive);
      if (batch.length === 0) break;
      let maxSeq = pageCursor;
      for (const m of batch) {
        maxSeq = Math.max(maxSeq, m.lastSeq);
        topicHeadSeq.set(topicId, Math.max(topicHeadSeq.get(topicId) ?? 0, m.lastSeq));
        if (maxSeqLimit === undefined || m.lastSeq <= maxSeqLimit) {
          collected.push(m);
        }
      }
      if (maxSeqLimit !== undefined && maxSeq >= maxSeqLimit) break;
      if (batch.length < 100 || maxSeq <= pageCursor) break;
      pageCursor = maxSeq;
    }
    return collected;
  }

  /**
   * Apply a sequence of already-fetched envelopes in HCS order, caching any decrypted
   * text/membership bubbles so concurrent peer sends are never dropped.
   */
  async function applyThreadEnvelopes(
    threadKey: string,
    messages: LedgerMessage[],
    explicit = false,
  ): Promise<void> {
    const current = session;
    const mls = engine;
    if (!current || !mls || messages.length === 0) return;
    const thread = threads.get(threadKey);
    if (!thread?.mls || !isRemoteTopicId(thread.topicId)) return;
    const epoch = lifecycle;
    const accountId = current.accountId;
    const stale = () => isStale(epoch, accountId);

    await ensurePendingCommitRestored(accountId, thread);
    if (stale()) return;

    const decryptedBubbles: ChatBubble[] = [];
    const parkedBubbles = await retryParkedRevocationCommits(accountId, threadKey, thread, mls, stale);
    if (stale()) return;
    if (parkedBubbles.length > 0) decryptedBubbles.push(...parkedBubbles);
    let mutated = false;

    for (const message of messages) {
      if (!thread.mls || stale()) break;
      if (message.lastSeq <= thread.cursor) continue;
      if (isSequenceGap(thread.cursor, message) && isNoopEnvelope(message.payload)) {
        handleSequenceGap(accountId, threadKey, thread.cursor, thread.mls, message);
        break;
      }
      if (await resolvePendingCommitAtMessage(accountId, threadKey, thread, message, explicit, stale)) {
        clearThreadOutOfSync(accountId, threadKey);
        mutated = true;
        continue;
      }
      try {
        const outcome = await decryptWithRevocationRefresh(accountId, mls, threadKey, thread, message, stale);
        if (stale()) return;
        if (outcome.status === "defer") break;
        if (outcome.status === "reject" || outcome.status === "parked") {
          thread.cursor = Math.max(thread.cursor, message.lastSeq);
          mutated = true;
          continue;
        }
        const { decoded } = outcome;
        thread.mls = decoded.state;
        thread.cursor = Math.max(thread.cursor, message.lastSeq);
        clearThreadOutOfSync(accountId, threadKey);
        mutated = true;
        if (
          thread.pendingCommit &&
          thread.mls.groupContext.epoch > thread.pendingCommit.baseEpoch
        ) {
          // An earlier winning commit advanced epoch past our pending commit.
          thread.pendingCommit = null;
        }
        if (decoded.membershipChange) {
          decryptedBubbles.push(
            ...membershipChangeBubbles(thread.topicId, message, decoded.sender, decoded.membershipChange),
          );
        }
        if (decoded.plaintext && decoded.sender) {
          const app = decodeAppMessage(decoded.plaintext);
          if (app && "body" in app && !isGroupPhotoBody(app.body)) {
            decryptedBubbles.push({
              ...("id" in app && app.id ? { id: app.id } : {}),
              from: decoded.sender,
              text: app.body,
              consensusTimestamp: message.consensusTimestamp,
              sequence: message.lastSeq,
              topicId: thread.topicId,
            });
          }
        }
      } catch {
        // R4-F2: Never skip past a real future-epoch sequence gap; stall so backfill can recover without forking.
        // Contiguous undecryptable/forged commits still advance so they cannot wedge the thread.
        if (isFutureEpochSequenceGap(thread.cursor, thread.mls, message)) {
          handleSequenceGap(accountId, threadKey, thread.cursor, thread.mls, message);
          break;
        }
        const env = decodeEnvelope(message.payload);
        if (env?.kind === EnvelopeKind.MLS_APP) {
          markThreadUndecryptable(accountId, threadKey);
        }
        thread.cursor = Math.max(thread.cursor, message.lastSeq);
        mutated = true;
      }
    }

    if (stale()) return;
    if (decryptedBubbles.length > 0) {
      rememberBubbles(accountId, threadKey, decryptedBubbles);
    }
    if (mutated) {
      await persistThread(threadKey, thread);
    }
  }

  /**
   * Fetch and apply any already-ordered envelopes on `threadKey`'s topic (up to `upToSeq` if given).
   */
  async function catchUpThreadEnvelopes(
    threadKey: string,
    interactive: boolean,
    upToSeq?: number,
  ): Promise<void> {
    const current = session;
    const mls = engine;
    if (!current || !mls || !apiSession) return;
    const thread = threads.get(threadKey);
    if (!thread?.mls || !isRemoteTopicId(thread.topicId)) return;
    const epoch = lifecycle;
    const accountId = current.accountId;
    const stale = () => isStale(epoch, accountId);
    if (loadParkedRevocations(accountId, thread.topicId).length > 0) {
      try {
        await syncDirectory(true);
      } catch {
        // Best-effort directory refresh for parked revocations.
      }
      if (stale()) return;
      const parkedBubbles = await retryParkedRevocationCommits(accountId, threadKey, thread, mls, stale);
      if (stale()) return;
      if (parkedBubbles.length > 0) rememberBubbles(accountId, threadKey, parkedBubbles);
    }
    const messages = await readTopicPaginated(thread.topicId, thread.cursor, interactive, upToSeq);
    if (stale() || messages.length === 0) return;
    await applyThreadEnvelopes(threadKey, messages, interactive);
  }

  /**
   * Ensure every active verified device belonging to accounts ALREADY in `thread.mls`
   * is included in the MLS group, and every verified-revoked leaf is removed, before
   * encrypting a new envelope.
   *
   * Uses relay-ordered commit acceptance with persisted pending-commit recovery:
   * - Never sends an app message while a prior posted commit is still unconfirmed.
   * - Confirms `posted.lastSeq` in relay read order (retrying up to ~3.5s on lag).
   * - If still unconfirmed after backoff, persists `pendingCommit` and fails closed;
   *   a later read resolves it without forking.
   */
  async function syncThreadDevices(threadKey: string, explicit: boolean): Promise<void> {
    const current = session;
    const mls = engine;
    if (!current || !mls || !apiSession) return;
    const initialThread = threads.get(threadKey);
    if (!initialThread?.mls || !isRemoteTopicId(initialThread.topicId)) return;
    const epoch = lifecycle;
    const accountId = current.accountId;
    const stale = () => isStale(epoch, accountId);

    await ensurePendingCommitRestored(accountId, initialThread);
    if (stale()) return;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await catchUpThreadEnvelopes(threadKey, explicit);
      if (stale()) return;

      const latestThread = threads.get(threadKey);
      if (!latestThread?.mls || !isRemoteTopicId(latestThread.topicId)) return;

      // Clear pendingCommit if its TTL expired or cursor already passed it, so sending never deadlocks.
      if (
        latestThread.pendingCommit &&
        (latestThread.cursor >= latestThread.pendingCommit.postedSeq ||
          isPendingCommitExpired(latestThread.pendingCommit))
      ) {
        latestThread.pendingCommit = null;
        await persistPendingCommit(accountId, latestThread.topicId, null);
      }

      // Never send an app message or post a second commit while a previous commit is still unconfirmed.
      if (latestThread.pendingCommit) {
        throw new Error(
          "Waiting for the relay to confirm a previous group update before sending. Try again.",
        );
      }

      const memberAccounts = accountsFromState(latestThread.mls);
      if (memberAccounts.length === 0) return;
      const present = devicesInState(latestThread.mls);
      const revokedIndices = leafIndicesForDevices(latestThread.mls, revoked);

      const now = Date.now();
      const missingBindings: VerifiedBinding[] = [];
      for (const account of memberAccounts) {
        const active = activeBindingsForAccount(bindings, revoked, account);
        for (const binding of active) {
          const key = `${binding.account}/${binding.deviceId}`;
          if (revoked.has(key)) continue;
          if (present.has(key)) continue;
          if ((keyPackageMissUntil.get(key) ?? 0) > now) continue;
          missingBindings.push(binding);
        }
      }

      if (missingBindings.length === 0 && revokedIndices.length === 0) return;

      const toAdd: DeviceMaterial[] = [];
      const inboxes: string[] = [];
      for (const binding of missingBindings) {
        if (stale()) return;
        const key = `${binding.account}/${binding.deviceId}`;
        try {
          const keyPackage = await findPeerKeyPackage(binding, explicit);
          if (!keyPackage) {
            keyPackageMissUntil.set(key, Date.now() + KEYPACKAGE_MISS_COOLDOWN_MS);
            continue;
          }
          const decoded = decodeKeyPackageBytes(keyPackage);
          const hex = [...decoded.leafNode.signaturePublicKey]
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join("");
          if (hex !== binding.deviceSigningKeyHex) continue;
          keyPackageMissUntil.delete(key);
          toAdd.push(
            mls.importPeer({
              account: binding.account,
              deviceId: binding.deviceId,
              keyPackage,
            }),
          );
          inboxes.push(binding.inboxTopic);
        } catch {
          keyPackageMissUntil.set(key, Date.now() + KEYPACKAGE_MISS_COOLDOWN_MS);
        }
      }
      if (stale()) return;

      const postClaimThread = threads.get(threadKey);
      if (!postClaimThread?.mls || !isRemoteTopicId(postClaimThread.topicId)) return;
      const latestPresent = devicesInState(postClaimThread.mls);
      const filteredAdd: DeviceMaterial[] = [];
      const filteredInboxes: string[] = [];
      for (let i = 0; i < toAdd.length; i += 1) {
        const dev = toAdd[i]!;
        if (latestPresent.has(`${dev.account}/${dev.deviceId}`)) continue;
        filteredAdd.push(dev);
        filteredInboxes.push(inboxes[i]!);
      }
      const latestRevokedIndices = leafIndicesForDevices(postClaimThread.mls, revoked);
      if (filteredAdd.length === 0 && latestRevokedIndices.length === 0) return;

      const previous = postClaimThread.mls;
      const cursorBefore = postClaimThread.cursor;
      const mustFailClosed = latestRevokedIndices.length > 0;
      let synced: Awaited<ReturnType<MlsEngine["syncMembers"]>>;
      let posted: LedgerMessage & { delivered?: boolean };
      try {
        synced = await mls.syncMembers(postClaimThread.mls, filteredAdd, latestRevokedIndices);
        if (stale()) return;
        posted = await submitEnvelope(postClaimThread.topicId, synced.commitEnvelope, explicit);
        if (stale()) return;
      } catch (cause) {
        postClaimThread.mls = previous;
        if (mustFailClosed) {
          throw new Error(
            cause instanceof Error && cause.message
              ? `Could not remove a revoked device before sending: ${cause.message}`
              : "Could not remove a revoked device before sending.",
          );
        }
        return;
      }

      const welcomePayload =
        synced.welcomeBytes && synced.tree && filteredInboxes.length > 0
          ? frameWelcomeForTopic(postClaimThread.topicId, synced.welcomeBytes, synced.tree)
          : undefined;
      const pendingRecord: PendingCommitRecord = {
        postedSeq: posted.lastSeq,
        baseEpoch: previous.groupContext.epoch,
        createdAt: Date.now(),
        state: synced.state,
        commitEnvelope: synced.commitEnvelope,
        ...(welcomePayload ? { welcomePayload } : {}),
        inboxes: [...new Set(filteredInboxes)],
      };

      // Relay-ordered commit acceptance: we MUST observe posted.lastSeq in relay read order
      // before adopting synced.state; never treat a lagging empty read as a win.
      let between: LedgerMessage[] = [];
      let observedPosted = false;
      for (const delayMs of RELAY_ORDER_BACKOFF_MS) {
        if (delayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        }
        if (stale()) return;
        try {
          between = await readTopicPaginated(
            postClaimThread.topicId,
            cursorBefore,
            explicit,
            posted.lastSeq,
          );
        } catch {
          between = [];
        }
        if (stale()) return;
        if (between.some((m) => m.lastSeq === posted.lastSeq)) {
          observedPosted = true;
          break;
        }
      }

      if (!observedPosted) {
        // Relay read endpoint has not caught up to posted.lastSeq: persist pendingCommit so
        // a later read adopts it (if first at this epoch) or drops it (if another commit won),
        // and fail closed so no app message is sent on an unresolved pending commit.
        postClaimThread.mls = previous;
        postClaimThread.pendingCommit = pendingRecord;
        await persistThread(threadKey, postClaimThread);
        throw new Error("Could not confirm commit ordering on the relay before sending.");
      }

      // Apply all earlier envelopes FIRST, then check whether an earlier winning commit
      // actually advanced the MLS epoch.
      const earlier = between.filter((m) => m.lastSeq < posted.lastSeq);
      if (earlier.length > 0) {
        await applyThreadEnvelopes(threadKey, earlier, explicit);
        if (stale()) return;
      }

      // Issue 5: Never adopt our commit or jump cursor if an earlier envelope was deferred.
      const lastEarlierSeq = earlier.length > 0 ? earlier[earlier.length - 1]!.lastSeq : 0;
      if (lastEarlierSeq > 0 && postClaimThread.cursor < lastEarlierSeq) {
        postClaimThread.pendingCommit = pendingRecord;
        await persistThread(threadKey, postClaimThread);
        throw new Error("Could not confirm commit ordering on the relay before sending.");
      }

      const currentEpoch = postClaimThread.mls?.groupContext.epoch ?? previous.groupContext.epoch;
      if (currentEpoch > previous.groupContext.epoch) {
        // Our commit lost the race: keep the winning state already applied from `earlier`,
        // skip our losing seq, do not send Welcomes, and retry cleanly.
        postClaimThread.pendingCommit = null;
        postClaimThread.cursor = Math.max(postClaimThread.cursor, posted.lastSeq);
        await persistThread(threadKey, postClaimThread);
        continue;
      }

      // Our commit won! Adopt synced.state, advance cursor, persist, and deliver Welcomes.
      postClaimThread.mls = synced.state;
      postClaimThread.pendingCommit = null;
      postClaimThread.cursor = Math.max(postClaimThread.cursor, posted.lastSeq);
      await persistThread(threadKey, postClaimThread);
      await deliverPendingWelcomes(pendingRecord, explicit, stale);
      return;
    }

    // Exhausted retries: fail closed if a verified-revoked leaf is still present.
    const finalThread = threads.get(threadKey);
    if (finalThread?.mls && leafIndicesForDevices(finalThread.mls, revoked).length > 0) {
      throw new Error("Could not remove a revoked device after concurrent updates. Try again.");
    }
  }

  /**
   * Issue 2 & Issue 5: Relay-ordered commit helper for group member add/remove so admin
   * membership commits never fork when racing a concurrent device-sync or peer commit.
   */
  async function submitOrderedCommit(
    accountId: string,
    threadKey: string,
    explicit: boolean,
    stale: () => boolean,
    build: (state: ClientState) => Promise<{
      state: ClientState;
      commitEnvelope: Uint8Array;
      welcomePayload?: Uint8Array;
      inboxes: string[];
    } | null>,
    maxAttempts = 3,
  ): Promise<"committed" | "noop" | "stale"> {
    const initialThread = threads.get(threadKey);
    if (!initialThread?.mls) throw new Error("Open the group after messaging is ready.");
    await ensurePendingCommitRestored(accountId, initialThread);
    if (stale()) return "stale";

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (isRemoteTopicId(initialThread.topicId)) {
        await catchUpThreadEnvelopes(threadKey, explicit);
        if (stale()) return "stale";
      }
      const latestThread = threads.get(threadKey);
      if (!latestThread?.mls) throw new Error("Open the group after messaging is ready.");
      if (
        latestThread.pendingCommit &&
        (latestThread.cursor >= latestThread.pendingCommit.postedSeq ||
          isPendingCommitExpired(latestThread.pendingCommit))
      ) {
        latestThread.pendingCommit = null;
        await persistPendingCommit(accountId, latestThread.topicId, null);
      }
      if (latestThread.pendingCommit) {
        throw new Error(
          "Waiting for the relay to confirm a previous group update before sending. Try again.",
        );
      }

      const previous = latestThread.mls;
      const cursorBefore = latestThread.cursor;
      const built = await build(previous);
      if (stale()) return "stale";
      if (!built) return "noop";

      const posted = await submitEnvelope(latestThread.topicId, built.commitEnvelope, explicit);
      if (stale()) return "stale";

      if (!isRemoteTopicId(latestThread.topicId)) {
        latestThread.mls = built.state;
        await persistThread(threadKey, latestThread);
        for (const inbox of new Set(built.inboxes)) {
          if (built.welcomePayload) await submitEnvelope(inbox, built.welcomePayload, explicit);
        }
        return "committed";
      }

      const pendingRecord: PendingCommitRecord = {
        postedSeq: posted.lastSeq,
        baseEpoch: previous.groupContext.epoch,
        createdAt: Date.now(),
        state: built.state,
        commitEnvelope: built.commitEnvelope,
        ...(built.welcomePayload ? { welcomePayload: built.welcomePayload } : {}),
        inboxes: [...new Set(built.inboxes)],
      };

      let between: LedgerMessage[] = [];
      let observedPosted = false;
      for (const delayMs of RELAY_ORDER_BACKOFF_MS) {
        if (delayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        }
        if (stale()) return "stale";
        try {
          between = await readTopicPaginated(
            latestThread.topicId,
            cursorBefore,
            explicit,
            posted.lastSeq,
          );
        } catch {
          between = [];
        }
        if (stale()) return "stale";
        if (between.some((m) => m.lastSeq === posted.lastSeq)) {
          observedPosted = true;
          break;
        }
      }

      if (!observedPosted) {
        latestThread.mls = previous;
        latestThread.pendingCommit = pendingRecord;
        await persistThread(threadKey, latestThread);
        throw new Error("Could not confirm commit ordering on the relay before sending.");
      }

      const earlier = between.filter((m) => m.lastSeq < posted.lastSeq);
      if (earlier.length > 0) {
        await applyThreadEnvelopes(threadKey, earlier, explicit);
        if (stale()) return "stale";
      }

      // Issue 5: Do not adopt if an earlier envelope was deferred.
      const lastEarlierSeq = earlier.length > 0 ? earlier[earlier.length - 1]!.lastSeq : 0;
      if (lastEarlierSeq > 0 && latestThread.cursor < lastEarlierSeq) {
        latestThread.pendingCommit = pendingRecord;
        await persistThread(threadKey, latestThread);
        throw new Error("Could not confirm commit ordering on the relay before sending.");
      }

      const currentEpoch = latestThread.mls?.groupContext.epoch ?? previous.groupContext.epoch;
      if (currentEpoch > previous.groupContext.epoch) {
        // Lost race to an earlier commit: keep winning state, skip our losing seq, rebuild & retry.
        latestThread.pendingCommit = null;
        latestThread.cursor = Math.max(latestThread.cursor, posted.lastSeq);
        await persistThread(threadKey, latestThread);
        continue;
      }

      // Won! Adopt built.state, advance cursor, persist, and deliver Welcomes only for the winner.
      latestThread.mls = built.state;
      latestThread.pendingCommit = null;
      latestThread.cursor = Math.max(latestThread.cursor, posted.lastSeq);
      await persistThread(threadKey, latestThread);
      await deliverPendingWelcomes(pendingRecord, explicit, stale);
      return "committed";
    }

    throw new Error("Could not confirm group update after concurrent changes. Try again.");
  }

  function rememberBinding(binding: VerifiedBinding | null): void {
    if (binding && !revoked.has(`${binding.account}/${binding.deviceId}`)) bindings.push(binding);
  }

  async function ingestDirectory(account: string, directory: DirectoryResponse): Promise<void> {
    if (!engine) return;
    if (!activeDirectoryTopic) {
      for (const device of directory.devices) {
        rememberDirectoryTopic(
          parseBindingText(device.binding.text)?.dirTopic ?? device.hcs.topicId,
        );
        if (activeDirectoryTopic) break;
      }
    }
    if (!activeDirectoryTopic) return;
    watchedAccounts.add(account);
    // Replay in causal HCS order: bindings first, then signed revocations by
    // revocation sequence, so sequential device-signed revocations verify
    // regardless of the order the API returned the rows in.
    const verifiedBindings = await applyDirectorySnapshot({
      directory: engine.directory,
      mirror,
      directoryTopic: activeDirectoryTopic,
      account,
      devices: directory.devices,
      activeDevices,
      revoked,
    });
    for (const verified of verifiedBindings) rememberBinding(verified);
    for (const device of directory.devices) {
      const deviceLabel = readServerDeviceLabel(device);
      if (deviceLabel) deviceLabels.set(device.deviceId, deviceLabel);
    }
  }

  let directorySyncInFlight: { key: string; promise: Promise<void> } | null = null;

  function directorySyncAccountKey(): string {
    const accounts = new Set<string>(watchedAccounts);
    if (session) accounts.add(session.accountId);
    for (const peer of threads.keys()) {
      if (!peer.startsWith("group:")) accounts.add(peer);
    }
    for (const group of groups.values()) {
      for (const member of group.members) accounts.add(member);
    }
    return [...accounts].sort().join(",");
  }

  async function syncDirectory(force = false): Promise<void> {
    const key = directorySyncAccountKey();
    if (!force && directorySyncInFlight && directorySyncInFlight.key === key) {
      return directorySyncInFlight.promise;
    }
    const promise = syncDirectoryInternal().finally(() => {
      if (directorySyncInFlight?.promise === promise) directorySyncInFlight = null;
    });
    directorySyncInFlight = { key, promise };
    return promise;
  }

  async function syncDirectoryInternal(): Promise<void> {
    if (!engine) return;
    if (apiSession) {
      const accounts = new Set<string>(watchedAccounts);
      if (session) accounts.add(session.accountId);
      for (const peer of threads.keys()) {
        if (!peer.startsWith("group:")) accounts.add(peer);
      }
      for (const group of groups.values()) {
        for (const member of group.members) accounts.add(member);
      }
      const list = [...accounts];
      if (list.length === 0) return;
      if (list.length === 1) {
        const account = list[0]!;
        await ingestDirectory(account, await apiSession.client.directoryGet(account));
        return;
      }
      const batch = await apiSession.client.directoryBatch(list.slice(0, 50));
      for (const row of batch.results) {
        await ingestDirectory(row.account, row.directory);
      }
      return;
    }
    if (!activeDirectoryTopic) return;
    const messages = await mirror.getMessages(activeDirectoryTopic, {
      afterSequence: directoryCursor,
    });
    for (const message of messages) {
      const binding = await applyDirectoryMessage({
        directory: engine.directory,
        mirror,
        directoryTopic: activeDirectoryTopic,
        message,
        activeDevices,
        revoked,
      });
      rememberBinding(binding);
      directoryCursor = Math.max(directoryCursor, message.lastSeq);
    }
  }

  async function findPeerKeyPackage(binding: VerifiedBinding, explicit = false): Promise<Uint8Array | null> {
    if (apiSession) {
      try {
        const claimed = await (explicit ? explicitApiClient(apiSession) : apiSession.client).keypackagesClaim({
          account: binding.account,
          deviceId: binding.deviceId,
        });
        return decodeBase64Url(claimed.keyPackage);
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 404 || cause.code === "NOT_FOUND")) {
          return null;
        }
        throw cause;
      }
    }
    const messages = await mirror.getMessages(binding.inboxTopic, { limit: 100 });
    let found: Uint8Array | null = null;
    for (const message of messages) {
      if (decodeEnvelope(message.payload)) continue;
      try {
        const keyPackage = decodeKeyPackageBytes(message.payload);
        const hex = [...keyPackage.leafNode.signaturePublicKey]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        if (hex === binding.deviceSigningKeyHex) found = message.payload;
      } catch {
        // Inbox also carries Welcome envelopes.
      }
    }
    return found;
  }

  function isRemoteTopicId(topicId: string | null | undefined): topicId is string {
    return Boolean(topicId && parseAccountId(topicId).ok);
  }

  async function submitEnvelope(topicId: string, payload: Uint8Array, explicit = false): Promise<LedgerMessage & { delivered?: boolean }> {
    if (!isRemoteTopicId(topicId)) {
      throw new Error("Remote topic submit requires a 0.0.x topic ID.");
    }
    const base = requireApi();
    const api = explicit ? { client: explicitApiClient(base) } : base;
    const posted = await api.client.topicsMessagesPost(
      topicId,
      { envelope: encodeBase64Url(payload) },
      encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    );
    return {
      topicId,
      firstSeq: posted.firstSeq,
      lastSeq: posted.lastSeq,
      consensusTimestamp: posted.consensusTimestamp,
      payload,
      delivered: posted.delivered,
    };
  }

  async function readTopic(
    topicId: string,
    afterSequence: number,
    interactive = true,
  ): Promise<LedgerMessage[]> {
    if (!isRemoteTopicId(topicId)) return [];
    if (apiSession) {
      const query = { after: afterSequence, limit: 100 };
      const result = interactive
        ? await apiSession.client.topicsMessagesGet(topicId, query)
        : await passiveClientCall<Awaited<ReturnType<typeof apiSession.client.topicsMessagesGet>>>(
            apiSession,
            "topicsMessagesGet",
            topicId,
            query,
          );
      return result.messages.flatMap((message) => {
        const payload = decodeBase64Url(message.payload);
        if (!payload) return [];
        return [
          {
            topicId,
            firstSeq: message.firstSeq,
            lastSeq: message.lastSeq,
            consensusTimestamp: message.consensusTimestamp,
            payload,
          },
        ];
      });
    }
    return mirror.getMessages(topicId, { afterSequence, limit: 100 });
  }

  function localSelfNotes(accountId: string): LocalEnvelope[] {
    return readAccountJson<LocalEnvelope[]>(LOCAL_SELF_KEY, accountId, []);
  }

  function writeLocalSelfNotes(accountId: string, notes: LocalEnvelope[]): void {
    writeAccountJson(LOCAL_SELF_KEY, accountId, notes);
  }

  async function resendLocalSelfNotes(
    accountId: string,
    topicId: string,
    explicit: boolean,
  ): Promise<void> {
    if (!apiSession || !isRemoteTopicId(topicId)) return;
    const notes = localSelfNotes(accountId);
    for (const note of notes) {
      const bytes = decodeBase64Url(note.payload);
      if (!bytes) continue;
      try {
        await submitEnvelope(topicId, bytes, explicit);
      } catch {
        // Best-effort replay: local notes remain preserved in gram-self-notes.
      }
    }
  }

  async function uploadKeyPackages(): Promise<void> {
    const api = apiSession;
    const current = session;
    if (!api || !engine || !current) return;
    const epoch = lifecycle;
    const accountId = current.accountId;
    let remaining: number | null = null;
    try {
      remaining = (await api.client.keypackagesCount()).remaining;
    } catch {
      // A failed count must not stop the upload: the last-resort package is replaced anyway.
      remaining = null;
    }
    if (isStale(epoch, accountId) || apiSession !== api) return;
    if (!engine) return;
    if (remaining !== null && remaining >= 1) return;
    const own = encodeBase64Url(engine.encodeOwnKeyPackage());
    await api.client.keypackagesPut({ packages: [own], lastResort: true });
    lastKeyPackageUploadAt = Date.now();
  }

  /**
   * Keep this device's KeyPackage published outside the login path too (refresh, poll),
   * so a device whose login-time upload failed or never ran still becomes reachable.
   */
  async function maintainKeyPackages(epoch: number, accountId: string): Promise<void> {
    const api = apiSession;
    if (!api || !api.tokens?.access || !engine || !session) return;
    if (isStale(epoch, accountId)) return;
    if (Date.now() - lastKeyPackageUploadAt < KEYPACKAGE_MAINTAIN_INTERVAL_MS) return;
    if (keyPackageMaintainInFlight) return keyPackageMaintainInFlight;
    keyPackageMaintainInFlight = uploadKeyPackages()
      .catch(() => {})
      .finally(() => {
        keyPackageMaintainInFlight = null;
      });
    return keyPackageMaintainInFlight;
  }

  function watchedTopics(): string[] {
    const topics = new Set<string>();
    if (isRemoteTopicId(inboxTopic)) topics.add(inboxTopic);
    for (const thread of threads.values()) {
      if (isRemoteTopicId(thread.topicId)) topics.add(thread.topicId);
    }
    return [...topics];
  }

  async function createSelfConversationTopic(accountId: string, explicit = false): Promise<string | null> {
    if (!apiSession) return null;
    try {
      const created = await (explicit ? explicitApiClient(apiSession) : apiSession.client).topicsCreate({
        kind: "conversation",
        members: [accountId],
      });
      return isRemoteTopicId(created.topicId) ? created.topicId : null;
    } catch {
      return null;
    }
  }

  async function persistSelfThread(accountId: string, thread: ThreadState): Promise<void> {
    threads.set(accountId, thread);
    await persistThread(accountId, thread);
    const stored = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
    stored[accountId] = thread.topicId;
    writeAccountJson(THREAD_KEY, accountId, stored);
    const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
    starts[thread.topicId] = thread.startedAt;
    writeAccountJson(THREAD_START_KEY, accountId, starts);
    topicSync?.update(watchedTopics());
  }

  async function upgradeSelfTopic(accountId: string, thread: ThreadState, explicit = false): Promise<ThreadState> {
    if (isRemoteTopicId(thread.topicId)) return thread;
    const created = await createSelfConversationTopic(accountId, explicit);
    if (!created) return thread;
    const upgraded = { ...thread, topicId: created };
    await persistSelfThread(accountId, upgraded);
    return upgraded;
  }

  function handleConversationDetached(event: WsConversationDetachedEvent): void {
    if (!session || !apiSession) return;
    const accountId = session.accountId;
    const epoch = lifecycle;
    const api = apiSession;
    detachRevision += 1;

    const topics = new Set<string>();
    // topicId is null for Announcements subscribers who are not members of this group.
    if (event.topicId) topics.add(event.topicId);
    for (const [topic, conversationId] of topicConversationIds) {
      if (conversationId === event.conversationId) topics.add(topic);
    }

    const candidates = new Map<string, GroupRecord>();
    for (const group of readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, [])) {
      candidates.set(group.id, group);
    }
    for (const group of groups.values()) candidates.set(group.id, group);
    const removedGroups = [...candidates.values()].filter(
      (group) =>
        group.id === event.conversationId ||
        (event.topicId !== null && group.topicId === event.topicId) ||
        topics.has(group.topicId),
    );
    for (const group of removedGroups) {
      if (group.topicId) topics.add(group.topicId);
    }

    const previous = pendingDetached.get(event.conversationId);
    const snapshot = previous ?? {
      groups: [] as GroupRecord[],
      threads: new Map<string, ThreadState>(),
      topics: new Set<string>(),
    };
    for (const topic of topics) {
      if (topic !== inboxTopic) snapshot.topics.add(topic);
    }
    for (const group of removedGroups) {
      if (!snapshot.groups.some((g) => g.id === group.id)) snapshot.groups.push(group);
    }

    const removedKeys = new Set(removedGroups.map((group) => "group:" + group.id));
    removedKeys.add("group:" + event.conversationId);
    for (const [key, thread] of threads) {
      if (
        removedKeys.has(key) ||
        (key !== accountId && thread.topicId !== inboxTopic && snapshot.topics.has(thread.topicId))
      ) {
        if (!snapshot.threads.has(key)) snapshot.threads.set(key, { ...thread });
        threads.delete(key);
        removedKeys.add(key);
      }
    }
    for (const group of removedGroups) {
      groups.delete(group.id);
      serverPendingByGroup.delete(group.id);
      threadActivity.delete("group:" + group.id);
    }
    pendingDetached.set(event.conversationId, snapshot);

    writeAccountJson(
      GROUP_KEY,
      accountId,
      readAccountJson<GroupRecord[]>(GROUP_KEY, accountId, []).filter(
        (group) => !removedGroups.some((removed) => removed.id === group.id),
      ),
    );
    const storedThreads = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
    let storedThreadsChanged = false;
    for (const [key, topic] of Object.entries(storedThreads)) {
      if (key !== accountId && (removedKeys.has(key) || snapshot.topics.has(topic))) {
        delete storedThreads[key];
        storedThreadsChanged = true;
      }
    }
    if (storedThreadsChanged) writeAccountJson(THREAD_KEY, accountId, storedThreads);

    const droppedTopics = [...snapshot.topics];
    dropTopicReceipts(droppedTopics);
    for (const topic of droppedTopics) {
      topicConversationIds.delete(topic);
      topicHeadSeq.delete(topic);
    }

    removeDetachedCommunityEntries(accountId, [
      { id: event.conversationId, topicId: event.topicId },
      ...removedGroups.map((group) => ({ id: group.id, topicId: group.topicId })),
    ]);
    emitGroups();
    emitThreadActivity();
    emitThreadPeers(accountId);
    topicSync?.update(watchedTopics());

    // Deleting a community sends one event per group; refresh both lists once for the burst.
    if (detachedRefreshScheduled) return;
    detachedRefreshScheduled = true;
    queueMicrotask(() => {
      if (isStale(epoch, accountId) || apiSession !== api) return;
      detachedRefreshScheduled = false;
      void (async () => {
        await Promise.all([
          syncServerGroups(epoch, accountId, api, false),
          syncServerCommunities(epoch, accountId, api, false),
        ]);
        if (isStale(epoch, accountId) || apiSession !== api) return;
        topicSync?.update(watchedTopics());
        notifyRealtime();
      })().catch(() => {});
    });
  }

  let typing: TypingIndicators | null = null;
  let cleanupTyping: (() => void) | null = null;
  const typingSessionListeners = new Set<() => void>();

  function resetTyping(): void {
    cleanupTyping?.();
    cleanupTyping = null;
    typing?.dispose();
    typing = null;
    for (const listener of typingSessionListeners) listener();
  }

  let chatStateSyncInFlight: Promise<void> | null = null;
  let chatStateSyncAgain = false;

  function threadTopicFor(accountId: string, threadKey: string): string | null {
    const thread = threads.get(threadKey);
    if (thread?.topicId) return thread.topicId;
    if (threadKey.startsWith("group:")) {
      const group = groups.get(threadKey.slice("group:".length));
      if (group?.topicId) return group.topicId;
    }
    const stored = readAccountJson<Record<string, string>>(THREAD_KEY, accountId, {});
    return stored[threadKey] ?? null;
  }

  function threadHeadSeq(threadKey: string): number {
    if (!session) return 0;
    const accountId = session.accountId;
    let head = 0;
    const topic = threadTopicFor(accountId, threadKey);
    if (topic) head = Math.max(head, topicHeadSeq.get(topic) ?? 0, threads.get(threadKey)?.cursor ?? 0);
    const cached =
      threadKey === accountId
        ? readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, accountId, [])
        : (readCachedBubbles(accountId)[threadKey] ?? []);
    for (const bubble of cached) {
      if (typeof bubble.sequence === "number") head = Math.max(head, bubble.sequence);
    }
    return head;
  }

  interface ChatStateControl {
    epoch: number;
    accountId: string;
    api: GramApiSession;
    deadTokens: Set<string>;
    authBlocked: boolean;
    recovery: Promise<void> | null;
    attempts: number;
    retryAt: number;
    timer: ReturnType<typeof setTimeout> | null;
    deferred: Map<string, ChatThreadStatePatch>;
    deferredSettings: ClientSettings;
    serverClears: Map<string, number>;
  }
  let chatStateControl: ChatStateControl | null = null;

  function disposeChatStateControl(): void {
    if (chatStateControl?.timer) clearTimeout(chatStateControl.timer);
    chatStateControl = null;
    clearPendingClears();
  }

  function getChatStateControl(api: GramApiSession, epoch: number, accountId: string): ChatStateControl {
    const existing = chatStateControl;
    if (
      existing &&
      existing.api === api &&
      existing.epoch === epoch &&
      existing.accountId === accountId
    ) return existing;
    disposeChatStateControl();
    const created: ChatStateControl = {
      epoch,
      accountId,
      api,
      deadTokens: new Set(),
      authBlocked: false,
      recovery: null,
      attempts: 0,
      retryAt: 0,
      timer: null,
      deferred: new Map(),
      deferredSettings: {},
      serverClears: new Map(),
    };
    chatStateControl = created;
    return created;
  }

  function chatControlCurrent(control: ChatStateControl): boolean {
    return (
      chatStateControl === control &&
      !isStale(control.epoch, control.accountId) &&
      apiSession === control.api
    );
  }

  function chatStatePaused(control: ChatStateControl): boolean {
    const token = control.api.tokens?.access;
    if (control.authBlocked) {
      if (control.recovery || !token || control.deadTokens.has(token)) return true;
      control.authBlocked = false;
    }
    return control.retryAt > Date.now();
  }

  function statusOf(cause: unknown): number | undefined {
    if (cause instanceof ApiError) return cause.status;
    return undefined;
  }

  function isRejectedChatState(cause: unknown): boolean {
    const status = statusOf(cause);
    return status !== undefined && status >= 400 && status < 500;
  }

  function startChatStateBackoff(control: ChatStateControl): void {
    if (!chatControlCurrent(control)) return;
    const retryAfter = Math.max(0, chatStateRetryAfterAt - Date.now());
    chatStateRetryAfterAt = 0;
    const delay = chatStateBackoffDelay(control.attempts, retryAfter);
    control.attempts += 1;
    control.retryAt = Math.max(control.retryAt, Date.now() + delay);
    chatStateSyncAgain = false;
    armChatStateTimer(control);
  }

  function armChatStateTimer(control: ChatStateControl): void {
    if (control.timer) clearTimeout(control.timer);
    control.timer = setTimeout(() => {
      control.timer = null;
      if (!chatControlCurrent(control)) return;
      if (control.retryAt > Date.now()) {
        armChatStateTimer(control);
        return;
      }
      void syncChatStateInternal(true);
    }, Math.max(0, control.retryAt - Date.now()));
  }

  function recoverChatStateAuth(control: ChatStateControl, failedToken: string | undefined): Promise<void> {
    if (control.recovery) return control.recovery;
    const recovery = (async () => {
      if (!chatControlCurrent(control)) throw new StaleAuthError();
      const currentToken = control.api.tokens?.access;
      if (
        currentToken &&
        currentToken !== failedToken &&
        !control.deadTokens.has(currentToken) &&
        !isJwtExpired(currentToken)
      ) return;

      const prefix = control.epoch + ":" + control.accountId + ":";
      if (authInFlight && authInFlight.key.startsWith(prefix)) {
        await authInFlight.promise;
      } else {
        await authenticateApi(false);
      }
      if (!chatControlCurrent(control)) throw new StaleAuthError();
      const next = control.api.tokens?.access;
      if (!next || control.deadTokens.has(next) || isJwtExpired(next)) {
        throw new ApiError(401, "UNAUTHORIZED", AUTH_FAILURE_MESSAGE, null);
      }
    })().catch((cause: unknown) => {
      if (chatControlCurrent(control) && !(cause instanceof StaleAuthError)) {
        if (statusOf(cause) === 429) {
          startChatStateBackoff(control);
        } else {
          control.authBlocked = true;
          chatStateSyncAgain = false;
        }
      }
      throw cause;
    });
    const tracked = recovery.finally(() => {
      if (control.recovery === tracked) control.recovery = null;
    });
    control.recovery = tracked;
    return tracked;
  }
  async function chatStateCall<T>(
    control: ChatStateControl,
    name: "chatStateGet" | "chatStateThreadUpdate" | "clientSettingsUpdate",
    ...args: unknown[]
  ): Promise<T> {
    const check = () => {
      if (!chatControlCurrent(control)) throw new StaleAuthError();
    };
    check();
    if (control.recovery) await control.recovery;
    check();
    if (control.retryAt > Date.now()) {
      throw new ApiError(429, "RATE_LIMITED", "rate limit exceeded", null);
    }
    if (chatStatePaused(control)) {
      throw new ApiError(401, "UNAUTHORIZED", AUTH_FAILURE_MESSAGE, null);
    }

    const invoke = (): Promise<T> => {
      check();
      const token = control.api.tokens?.access;
      if (!token || control.deadTokens.has(token)) {
        throw new ApiError(401, "UNAUTHORIZED", AUTH_FAILURE_MESSAGE, null);
      }
      const originals = originalClientMethods.get(control.api.client);
      const fn =
        originals?.[name] ??
        (control.api.client as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>)[name]!;
      return fn(...args) as Promise<T>;
    };

    try {
      let sent = control.api.tokens?.access;
      if (sent && (control.deadTokens.has(sent) || isJwtExpired(sent))) {
        control.deadTokens.add(sent);
        await recoverChatStateAuth(control, sent);
        check();
        sent = control.api.tokens?.access;
        return await invokeAndBlockIfRejected(sent);
      }
      try {
        return await invoke();
      } catch (cause) {
        check();
        if (!(cause instanceof ApiError) || cause.status !== 401) throw cause;
        if (sent) control.deadTokens.add(sent);
        await recoverChatStateAuth(control, sent);
        check();
        return await invokeAndBlockIfRejected(control.api.tokens?.access);
      }
    } catch (cause) {
      if (
        chatControlCurrent(control) &&
        cause instanceof ApiError &&
        cause.status === 429 &&
        control.retryAt <= Date.now()
      ) {
        startChatStateBackoff(control);
      }
      throw cause;
    }

    async function invokeAndBlockIfRejected(token: string | undefined): Promise<T> {
      try {
        return await invoke();
      } catch (cause) {
        check();
        if (cause instanceof ApiError && cause.status === 401) {
          if (token) control.deadTokens.add(token);
          control.authBlocked = true;
          chatStateSyncAgain = false;
        }
        throw cause;
      }
    }
  }

  function mergeDeferredPatch(
    previous: ChatThreadStatePatch | undefined,
    patch: ChatThreadStatePatch,
  ): ChatThreadStatePatch {
    const next = { ...previous, ...patch };
    if (typeof previous?.clearedUpToSeq === "number" || typeof patch.clearedUpToSeq === "number") {
      next.clearedUpToSeq = Math.max(previous?.clearedUpToSeq ?? 0, patch.clearedUpToSeq ?? 0);
    }
    if (typeof previous?.readUpTo === "number" && (patch.readUpTo == null || previous.readUpTo > patch.readUpTo)) {
      next.readUpTo = previous.readUpTo;
    }
    return next;
  }

  function threadCachedMessages(accountId: string, threadKey: string): ChatBubble[] {
    return threadKey === accountId
      ? readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, accountId, [])
      : (readCachedBubbles(accountId)[threadKey] ?? []);
  }

  function rememberPendingClear(accountId: string, threadKey: string, value: number): void {
    const existing = getPendingClear(accountId, threadKey);
    if (existing) {
      existing.local = Math.max(existing.local, value);
      return;
    }
    const control = chatStateControl;
    const server = control?.accountId === accountId ? control.serverClears.get(threadKey) : undefined;
    const local = readThreadPrefs(accountId)[threadKey]?.clearedUpToSeq;
    setPendingClear(accountId, threadKey, {
      previous: server ?? (local !== value ? local : undefined),
      local: value,
      messages: [...threadCachedMessages(accountId, threadKey)],
    });
  }

  function rollbackClear(
    control: ChatStateControl,
    threadKey: string,
    rejected: number,
    firstSync = false,
  ): void {
    if (!chatControlCurrent(control)) return;
    const { accountId } = control;
    const pending = getPendingClear(accountId, threadKey);
    deletePendingClear(accountId, threadKey);
    const prefs = readThreadPrefs(accountId);
    const current = prefs[threadKey] ?? {};
    if ((current.clearedUpToSeq ?? 0) !== rejected) return;
    const server = control.serverClears.get(threadKey);
    const restored = firstSync
      ? (server ?? 0)
      : Math.max(server ?? 0, pending?.previous ?? 0);
    const next = { ...current };
    if (restored > 0) next.clearedUpToSeq = restored;
    else delete next.clearedUpToSeq;
    prefs[threadKey] = next;
    writeThreadPrefs(accountId, prefs);

    const messages = dropClearedBubbles(
      accountId,
      threadKey,
      mergeChatBubbles(pending?.messages ?? [], threadCachedMessages(accountId, threadKey)),
    );
    if (messages.length > 0) writeCachedBubblesForThread(accountId, threadKey, messages);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent<ChatClearRestore>(CHAT_CLEAR_RESTORED_EVENT, {
          detail: { accountId, threadKey, messages },
        }),
      );
      window.dispatchEvent(new CustomEvent(CHAT_STATE_EVENT, { detail: accountId }));
    }
  }

  function rememberServerClears(control: ChatStateControl, state: ChatStateResponse): void {
    control.serverClears.clear();
    for (const row of state.threads) control.serverClears.set(row.threadKey, row.clearedUpToSeq);
  }
  const threadStateWrites = new Map<string, Promise<boolean>>();

  async function pushThreadState(threadKey: string, patch: ChatThreadStatePatch): Promise<boolean> {
    const current = session;
    const api = apiSession;
    if (!current || !api?.tokens?.access) return false;
    const epoch = lifecycle;
    const accountId = current.accountId;
    const control = getChatStateControl(api, epoch, accountId);
    if ((patch.clearedUpToSeq ?? 0) > 0) {
      rememberPendingClear(accountId, threadKey, patch.clearedUpToSeq!);
    }
    const key = JSON.stringify([epoch, accountId, threadKey]);
    const previous = threadStateWrites.get(key);
    const send = async (): Promise<boolean> => {
      if (isStale(epoch, accountId) || apiSession !== api) return false;
      let outgoing = mergeDeferredPatch(control.deferred.get(threadKey), patch);
      control.deferred.delete(threadKey);
      try {
        if (typeof outgoing.readUpTo === "number") {
          outgoing.readUpTo = Math.max(
            outgoing.readUpTo,
            readThreadPrefs(accountId)[threadKey]?.readUpTo ?? 0,
          );
        }
        if (chatStatePaused(control)) {
          control.deferred.set(threadKey, outgoing);
          return false;
        }
        await chatStateCall(control, "chatStateThreadUpdate", threadKey, outgoing);
        if ((outgoing.clearedUpToSeq ?? 0) > 0 && chatControlCurrent(control)) {
          control.serverClears.set(
            threadKey,
            Math.max(control.serverClears.get(threadKey) ?? 0, outgoing.clearedUpToSeq!),
          );
          const pending = getPendingClear(accountId, threadKey);
          if (pending && pending.local <= outgoing.clearedUpToSeq!) deletePendingClear(accountId, threadKey);
        }
        return !isStale(epoch, accountId) && apiSession === api;
      } catch (cause) {
        if (!chatControlCurrent(control)) return false;
        if ((outgoing.clearedUpToSeq ?? 0) > 0 && isRejectedChatState(cause)) {
          const rejected = outgoing.clearedUpToSeq!;
          rollbackClear(control, threadKey, rejected);
          void syncChatStateInternal(true);
          return false;
        }
        if ((statusOf(cause) === 429 || statusOf(cause) === 401) && chatStatePaused(control)) {
          outgoing = { ...outgoing };
          control.deferred.set(threadKey, mergeDeferredPatch(control.deferred.get(threadKey), outgoing));
        }
        // Offline or rejected: keep the local change; the next sync uploads it if the server has no row.
        return false;
      }
    };
    const write = previous ? previous.then(send, send) : send();
    threadStateWrites.set(key, write);
    try {
      return await write;
    } finally {
      if (threadStateWrites.get(key) === write) threadStateWrites.delete(key);
    }
  }

  async function flushDeferredChatState(control: ChatStateControl): Promise<void> {
    for (const [threadKey, patch] of [...control.deferred]) {
      if (!chatControlCurrent(control)) throw new StaleAuthError();
      control.deferred.delete(threadKey);
      const prefs = readThreadPrefs(control.accountId)[threadKey];
      const revision = prefs?.readPending;
      try {
        await chatStateCall(control, "chatStateThreadUpdate", threadKey, patch);
        if (!chatControlCurrent(control)) throw new StaleAuthError();
        if (patch.readUpTo !== undefined || patch.markedUnread !== undefined) {
          acknowledgeRead(control.accountId, threadKey, revision);
        }
        if ((patch.clearedUpToSeq ?? 0) > 0) {
          control.serverClears.set(threadKey, patch.clearedUpToSeq!);
          const pending = getPendingClear(control.accountId, threadKey);
          if (pending && pending.local <= patch.clearedUpToSeq!) {
            deletePendingClear(control.accountId, threadKey);
          }
        }
      } catch (cause) {
        if (!chatControlCurrent(control)) throw cause;
        if ((patch.clearedUpToSeq ?? 0) > 0 && isRejectedChatState(cause)) {
          rollbackClear(control, threadKey, patch.clearedUpToSeq!);
        }
        if (statusOf(cause) === 429 || statusOf(cause) === 401) {
          if ((patch.clearedUpToSeq ?? 0) > 0) {
            const { clearedUpToSeq: _discarded, ...remaining } = patch;
            if (Object.keys(remaining).length > 0) {
              control.deferred.set(
                threadKey,
                mergeDeferredPatch(remaining, control.deferred.get(threadKey) ?? {}),
              );
            }
          } else {
            control.deferred.set(
              threadKey,
              mergeDeferredPatch(patch, control.deferred.get(threadKey) ?? {}),
            );
          }
          throw cause;
        }
      }
    }
    if (Object.keys(control.deferredSettings).length > 0) {
      const patch = control.deferredSettings;
      control.deferredSettings = {};
      try {
        await chatStateCall(control, "clientSettingsUpdate", patch);
      } catch (cause) {
        if (chatControlCurrent(control) && (statusOf(cause) === 429 || statusOf(cause) === 401)) {
          control.deferredSettings = { ...patch, ...control.deferredSettings };
        }
        throw cause;
      }
    }
  }

  let chatStateFlight: { epoch: number; api: GramApiSession; started: boolean } | null = null;

  async function syncChatStateInternal(changed = true): Promise<void> {
    const current = session;
    const api = apiSession;
    if (!current || !api) return;
    const epoch = lifecycle;
    const accountId = current.accountId;
    if (!api.tokens?.access) return;
    const control = getChatStateControl(api, epoch, accountId);
    if (chatStatePaused(control)) return;

    if (chatStateSyncInFlight) {
      const flight = chatStateFlight;
      const same = flight && flight.epoch === epoch && flight.api === api;
      // Triggers before the first GET share it. Later changes need one fresh snapshot.
      if (!same || (flight.started && changed)) chatStateSyncAgain = true;
      return chatStateSyncInFlight;
    }
    const flight = { epoch, api, started: false };
    chatStateFlight = flight;
    let failed = false;
    const run = (async () => {
      // Coalesce startup, reconnect and event triggers from the same turn.
      await Promise.resolve();
      if (isStale(epoch, accountId) || apiSession !== api) return;
      if (chatStatePaused(control)) {
        failed = true;
        return;
      }
      flight.started = true;
      let state;
      try {
        await flushDeferredChatState(control);
        state = await chatStateCall<ChatStateResponse>(control, "chatStateGet");
      } catch {
        failed = true;
        return;
      }
      if (isStale(epoch, accountId) || apiSession !== api) return;
      rememberServerClears(control, state);
      if (!chatStateSynced(accountId)) {
        // First sync on this device: upload chat-list actions made before cross-device sync existed.
        for (const upload of localThreadUploads(accountId, state.threads)) {
          try {
            await chatStateCall(control, "chatStateThreadUpdate", upload.threadKey, upload.patch);
          } catch (cause) {
            if (
              !isRejectedChatState(cause) ||
              (upload.patch.clearedUpToSeq ?? 0) <= 0
            ) {
              failed = true;
              return;
            }
            if (isStale(epoch, accountId) || apiSession !== api) return;
            rollbackClear(control, upload.threadKey, upload.patch.clearedUpToSeq!, true);
            // Stop on authentication or rate-limit failures; a later sync will refetch.
            if (statusOf(cause) === 401 || statusOf(cause) === 429) {
              failed = true;
              return;
            }
            // Do not let a rejected clear marker block the rest of the first sync.
            const { clearedUpToSeq: _rejectedClear, ...remaining } = upload.patch;
            if (Object.keys(remaining).length > 0) {
              try {
                await chatStateCall(control, "chatStateThreadUpdate", upload.threadKey, remaining);
              } catch {
                failed = true;
                return;
              }
            }
          }
          if (isStale(epoch, accountId) || apiSession !== api) return;
        }
        const settingsPatch = localSettingsUpload(accountId, state.settings);
        if (Object.keys(settingsPatch).length > 0) {
          try {
            await chatStateCall(control, "clientSettingsUpdate", settingsPatch);
          } catch {
            failed = true;
            return;
          }
          if (isStale(epoch, accountId) || apiSession !== api) return;
        }
        try {
          state = await chatStateCall<ChatStateResponse>(control, "chatStateGet");
        } catch {
          failed = true;
          return;
        }
        if (isStale(epoch, accountId) || apiSession !== api) return;
        rememberServerClears(control, state);
        markChatStateSynced(accountId);
      }
      control.attempts = 0;
      control.retryAt = 0;
      applyServerChatState(accountId, state);
      // Pending-invite dismissals are already stored per recipient on the server.
      await syncPendingDmsInternal(epoch, accountId, api, false).catch(() => {});
      if (isStale(epoch, accountId) || apiSession !== api) return;
      notifyRealtime();
    })();
    chatStateSyncInFlight = run;
    try {
      await run;
    } finally {
      if (chatStateSyncInFlight === run) {
        chatStateSyncInFlight = null;
        chatStateFlight = null;
      }
      if (chatStateSyncAgain) {
        chatStateSyncAgain = false;
        const switched = isStale(epoch, accountId) || apiSession !== api;
        if (switched || (!chatStatePaused(control) && !failed)) {
          void syncChatStateInternal(true);
        }
      }
    }
  }

  function startRealtime(): void {
    if (!apiSession) return;
    markStartupStart("realtime-connect");
    topicSync?.stop();
    resetTyping();
    const realtimeApi = apiSession;
    const realtimeEpoch = lifecycle;
    let typingSession: TypingIndicators | null = null;
    topicSync = createTopicSync({
      client: apiSession.client,
      onEvent: (event) => {
        if (event?.type === "chat_state") {
          if (apiSession === realtimeApi && lifecycle === realtimeEpoch) {
            void syncChatStateInternal();
          }
          return;
        }
        if (event?.type === "conversation_detached") {
          if (apiSession === realtimeApi && lifecycle === realtimeEpoch) {
            handleConversationDetached(event);
          }
          return;
        }
        if (event?.type === "typing") {
          if (apiSession === realtimeApi && lifecycle === realtimeEpoch) {
            typingSession?.receive(event);
          }
          return;
        }
        if (event?.type === "receipt") {
          applyReceiptEvent(event);
          return;
        }
        notifyRealtime();
      },
      onOpen: () => {
        markStartupEnd("realtime-connect");
        if (typingSession) void typingSession.refreshSetting(true);
        // Reconnects and the first connection both re-read the server as the source of truth.
        if (apiSession === realtimeApi && lifecycle === realtimeEpoch) {
          void syncChatStateInternal();
        }
      },
    });
    const typingClient = realtimeApi.client;
    if (session && typingClient.typingIndicatorsSettingsGet) {
      typingSession = new TypingIndicators(session.accountId, {
        topicFor: (threadKey) => {
          const topicId = threads.get(threadKey)?.topicId;
          return isRemoteTopicId(topicId) ? topicId : null;
        },
        send: (message) => topicSync?.send?.(message) ?? false,
        loadSetting: async () =>
          (await typingClient.typingIndicatorsSettingsGet()).typingIndicators,
      });
      const currentTyping = typingSession;
      typing = currentTyping;

      // The UI updates this preference directly through the shared API client.
      const originalUpdate = typingClient.typingIndicatorsSettingsUpdate.bind(typingClient);
      const originalDescriptor = typingWrappers.get(typingClient);
      const updateBase = originalDescriptor ?? originalUpdate;
      typingWrappers.set(typingClient, updateBase);
      const updateWrapper: typeof typingClient.typingIndicatorsSettingsUpdate = async (body) => {
        if (!body.typingIndicators) currentTyping.setEnabled(false);
        try {
          const result = await updateBase(body);
          currentTyping.setEnabled(result.typingIndicators);
          return result;
        } catch (error) {
          void currentTyping.refreshSetting(true);
          throw error;
        }
      };
      typingClient.typingIndicatorsSettingsUpdate = updateWrapper;

      const refresh = () => {
        if (document.visibilityState !== "hidden") void currentTyping.refreshSetting(true);
      };
      const changed = (event: Event) => {
        const detail = (event as CustomEvent<unknown>).detail;
        if (typeof detail === "boolean") currentTyping.setEnabled(detail);
        else refresh();
      };
      window.addEventListener("focus", refresh);
      window.addEventListener(TYPING_SETTINGS_EVENT, changed);
      const interval = window.setInterval(refresh, 30_000);
      cleanupTyping = () => {
        window.removeEventListener("focus", refresh);
        window.removeEventListener(TYPING_SETTINGS_EVENT, changed);
        window.clearInterval(interval);
        if (typingClient.typingIndicatorsSettingsUpdate === updateWrapper) {
          typingClient.typingIndicatorsSettingsUpdate = updateBase;
        }
      };
      for (const listener of typingSessionListeners) listener();
      void currentTyping.refreshSetting(true);
    }
    topicSync.start(watchedTopics());
  }

  class PassiveDeviceLinkRequired extends Error {
    constructor() {
      super(DEVICE_LINK_REFRESH_NOTICE);
      this.name = "PassiveDeviceLinkRequired";
    }
  }

  type PendingDeviceRegistration = {
    resetRequiresRevocation?: boolean;
    accountId: string;
    deviceId: string;
    text: string;
    sig: string;
    keyType: "ed25519" | "ecdsa";
    /** Wallet-signed KEY_REVOKE for the prior device of this installation (R2-C1). */
    replaceRevokeEnvelope?: string;
  };
  /**
   * A HashPack-approved binding whose POST /v1/devices/register failed on the network.
   * Kept so the next link attempt re-sends the SAME approved signature instead of
   * asking the user to approve again.
   */
  let pendingDeviceRegistration: PendingDeviceRegistration | null = null;
  /** Set when the user rejects (or the wallet fails) the device-link signature. */
  let deviceLinkRejected: { epoch: number; accountId: string } | null = null;
  let bindInFlight: {
    key: string;
    interactive: boolean;
    promise: Promise<StoredDevice>;
  } | null = null;

  function deviceLinkCoolingDown(epoch: number, accountId: string): boolean {
    return (
      deviceLinkRejected !== null &&
      deviceLinkRejected.epoch === epoch &&
      deviceLinkRejected.accountId === accountId
    );
  }

  async function registerApprovedBinding(
    api: GramApiSession,
    pending: PendingDeviceRegistration,
  ): Promise<void> {
    // retryTransientFetch retries /v1/devices/register on iOS "Load failed" with the
    // same body, so the already-approved signature is reused.
    if (pending.replaceRevokeEnvelope && apiUrl) {
      // Register with the signed replacement so the server revokes the old
      // same-installation device atomically inside the locked register transaction.
      const response = await fetchImpl(`${apiUrl.replace(/\/$/, "")}/v1/devices/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: pending.text,
          sig: pending.sig,
          keyType: pending.keyType,
          replaceRevokeEnvelope: pending.replaceRevokeEnvelope,
        }),
      });
      if (!response.ok) {
        let message = "Could not link this device.";
        try {
          const body = (await response.json()) as { error?: { message?: string } };
          if (body.error?.message) message = body.error.message;
        } catch {
          // keep default
        }
        throw new ApiError(response.status, "REGISTER_FAILED" as never, message, null);
      }
    } else {
      await api.client.devicesRegister({
        text: pending.text,
        sig: pending.sig,
        keyType: pending.keyType,
      });
    }
    if (
      !pending.resetRequiresRevocation ||
      pending.replaceRevokeEnvelope ||
      explicitResetChoice(pending.accountId, pending.deviceId)
    ) {
      clearResetRevocation(pending.accountId, pending.deviceId);
    }
    await revokeReplacedInstallationDevice(api).catch(() => {});
  }

  async function lookupReplaceCandidate(
    accountId: string,
  ): Promise<{ deviceId: string; deviceSigningKeyHex: string } | null> {
    if (!apiUrl || !installationId()) return null;
    try {
      const response = await fetchImpl(
        `${apiUrl.replace(/\/$/, "")}/v1/devices/replace-candidate?account=${encodeURIComponent(accountId)}`,
      );
      if (!response.ok) return null;
      const body = (await response.json()) as { deviceId?: string | null; deviceSigningKeyHex?: string };
      if (!body.deviceId || !body.deviceSigningKeyHex) return null;
      return { deviceId: body.deviceId, deviceSigningKeyHex: body.deviceSigningKeyHex };
    } catch {
      return null;
    }
  }

  async function signReplacementRevoke(
    wallet: HederaWalletSession,
    accountId: string,
    candidate: { deviceId: string; deviceSigningKeyHex: string },
    dirTopic: string,
    keyType: "ed25519" | "ecdsa",
  ): Promise<string | undefined> {
    let text = "";
    try {
      const signed = await signWalletRevocation(wallet, {
        network: "mainnet",
        account: accountId,
        deviceId: candidate.deviceId,
        deviceSigningKeyHex: candidate.deviceSigningKeyHex,
        dirTopic,
        issuedAt: utcStamp(new Date()),
        nonce: nonceHex(),
      });
      text = signed.text;
      return encodeBase64Url(
        encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.KEY_REVOKE,
          offchain: false,
          body: new Uint8Array(encodeKeyRevokeBody({
            v: 1,
            by: "wallet",
            kt: keyType,
            text,
            sig: signed.signatureMapB64url,
          })),
        }),
      );
    } catch {
      // User declined the replacement signature: continue without it. Below the cap the
      // follow-up revoke still runs; at the cap register returns 409 and the cap panel opens.
      return undefined;
    }
  }

  async function revokeReplacedInstallationDevice(api: GramApiSession): Promise<void> {
    if (!apiUrl || !storedDevice) return;
    if (explicitResetChoice(storedDevice.material.account, storedDevice.material.deviceId)) return;
    const token = api.tokens?.access;
    if (!token) return;
    const response = await baseFetch(`${apiUrl.replace(/\/$/, "")}/v1/devices/replaced`, {
      headers: {
        authorization: `Bearer ${token}`,
        [INSTALLATION_HEADER]: installationId(),
      },
    });
    if (!response.ok) return;
    const body = (await response.json()) as { deviceId?: string | null; deviceSigningKeyHex?: string };
    if (!body.deviceId || !body.deviceSigningKeyHex || body.deviceId === storedDevice.material.deviceId) return;
    const text = buildRevocationText({
      network: "mainnet",
      account: session?.accountId ?? "",
      deviceId: body.deviceId,
      deviceSigningKeyHex: body.deviceSigningKeyHex,
      dirTopic: activeDirectoryTopic ?? directoryTopic ?? "",
      issuedAt: utcStamp(new Date()),
      nonce: nonceHex(),
    });
    const signature = await storedDevice.suite.signature.sign(
      storedDevice.privatePackage.signaturePrivateKey,
      deviceRevokeSigningBytes(text),
    );
    const envelope = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_REVOKE,
        offchain: false,
        body: encodeKeyRevokeBody({
          v: 1,
          by: "device",
          signerDeviceId: storedDevice.material.deviceId,
          text,
          sig: encodeBase64Url(signature),
        }),
      }),
    );
    await explicitApiClient(api).devicesRevoke({ envelope });
  }

  async function flushPendingRevokesForAccount(
    accountId: AccountId,
    api: GramApiSession,
  ): Promise<void> {
    const queued = pendingRevokesFor(accountId);
    for (const item of queued) {
      try {
        await explicitApiClient(api).devicesRevoke({ envelope: item.envelope });
        removePendingRevoke(accountId, item.deviceId);
      } catch (cause) {
        if (cause instanceof ApiError && (cause.status === 404 || cause.status === 400)) {
          removePendingRevoke(accountId, item.deviceId);
        }
      }
    }
  }

  async function revokeDeviceOnSignOut(accountId: AccountId): Promise<void> {
    if (!apiUrl) return;
    const dir = activeDirectoryTopic ?? directoryTopic;
    if (!dir) return;
    let dev: StoredDevice | null = session?.accountId === accountId ? storedDevice : null;
    if (!dev) {
      try {
        dev = await loadDevice(keyStoreFor(`${accountId}:device`), accountId);
      } catch {
        dev = null;
      }
    }
    if (!dev) return;
    const deviceId = dev.material.deviceId;
    const pkBytes = dev.material.publicPackage.leafNode.signaturePublicKey;
    const pkHex = Array.from(pkBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const text = buildRevocationText({
      network: "mainnet",
      account: accountId,
      deviceId,
      deviceSigningKeyHex: pkHex,
      dirTopic: dir,
      issuedAt: utcStamp(new Date()),
      nonce: nonceHex(),
    });
    const signature = await dev.suite.signature.sign(
      dev.privatePackage.signaturePrivateKey,
      deviceRevokeSigningBytes(text),
    );
    const envelope = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_REVOKE,
        offchain: false,
        body: encodeKeyRevokeBody({
          v: 1,
          by: "device",
          signerDeviceId: deviceId,
          text,
          sig: encodeBase64Url(signature),
        }),
      }),
    );
    const token =
      (session?.accountId === accountId ? apiSession?.tokens?.access : null) ??
      readStoredTokens(accountId)?.access ??
      null;
    if (!token) {
      enqueuePendingRevoke({ accountId, deviceId, envelope, queuedAt: new Date().toISOString() });
      return;
    }
    try {
      const response = await baseFetch(`${apiUrl.replace(/\/$/, "")}/v1/devices/revoke-self`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ envelope }),
      });
      if (!response.ok && response.status !== 404) {
        enqueuePendingRevoke({ accountId, deviceId, envelope, queuedAt: new Date().toISOString() });
      }
    } catch {
      enqueuePendingRevoke({ accountId, deviceId, envelope, queuedAt: new Date().toISOString() });
    }
  }

  type PendingResetRevocation = { newDeviceId: string; oldDeviceId: string; envelope: string };
  const pendingResetRevocations = new Map<string, PendingResetRevocation>();
  let resetRelink: { accountId: string; deviceId: string; oldAlreadyRevoked?: boolean } | null = null;
  const explicitResetChoices = new Map<string, { deviceId: string }>();

  function readLocal(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function writeLocal(key: string, value: string | null): void {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      // In-memory state remains available for this session.
    }
  }

  async function bindDeviceIfNeeded(
    next: HederaWalletSession,
    device: StoredDevice,
    interactive = true,
    explicit = false,
  ): Promise<void> {
    const api = requireApi();
    const epoch = lifecycle;
    const own = await api.client.directoryGet(next.accountId);
    if (isStale(epoch, next.accountId)) return;
    await finishResetRevocation(next.accountId, device.material.deviceId);
    if (isStale(epoch, next.accountId)) return;
    const currentRow = own.devices.find((item) => item.deviceId === device.material.deviceId);
    if (currentRow?.status === "active") {
      setUnverifiedDeviceRevocation(next.accountId, null);
      if (pendingDeviceRegistration?.accountId === next.accountId) pendingDeviceRegistration = null;
      rememberDirectoryTopic(
        parseBindingText(currentRow.binding.text)?.dirTopic ?? currentRow.hcs.topicId,
      );
      inboxTopic = own.inboxTopics[device.material.deviceId] ?? inboxTopic;
      return;
    }
    if (currentRow?.status === "revoked") {
      const topic =
        directoryTopic ??
        activeDirectoryTopic ??
        parseBindingText(currentRow.binding.text)?.dirTopic ??
        "";
      const verified = await verifyDeviceRevocation({
        mirror,
        directoryTopic: topic,
        account: next.accountId,
        deviceId: device.material.deviceId,
        signingPublicKey: device.material.publicPackage.leafNode.signaturePublicKey,
        devices: own.devices,
      });
      if (isStale(epoch, next.accountId)) return;
      if (!verified) {
        setUnverifiedDeviceRevocation(next.accountId, device.material.deviceId);
        throw new Error(UNVERIFIED_REVOCATION_MESSAGE);
      }
      setUnverifiedDeviceRevocation(next.accountId, null);
      throw new RevokedDeviceError();
    }
    // An approved signature is waiting to be registered: finish it without prompting.
    const pending = pendingDeviceRegistration;
    if (
      pending &&
      pending.accountId === next.accountId &&
      pending.deviceId === device.material.deviceId
    ) {
      try {
        await registerApprovedBinding(api, pending);
      } catch (cause) {
        if (!isStale(epoch, next.accountId)) {
          if (cause instanceof ApiError && pendingDeviceRegistration === pending) {
            // Server rejected the stored binding (e.g. expired prepare): drop it.
            pendingDeviceRegistration = null;
          }
          deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
        }
        throw cause;
      }
      if (!isStale(epoch, next.accountId)) {
        if (pendingDeviceRegistration === pending) pendingDeviceRegistration = null;
        deviceBindRequired = false;
        deviceLinkRejected = null;
      }
      return;
    }
    if (!interactive) {
      // Passive refresh must not open HashPack signMessage. Leave linking pending.
      if (!isStale(epoch, next.accountId)) deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
      throw new PassiveDeviceLinkRequired();
    }
    if (deviceLinkCoolingDown(epoch, next.accountId) && !explicit) {
      // The user already rejected / failed the HashPack prompt. Background ticks,
      // polling, re-renders and mount restores must not re-prompt in a loop.
      if (!isStale(epoch, next.accountId)) deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
      throw new Error(DEVICE_LINK_REQUIRED_MESSAGE);
    }
    // The server enforces the 5-device cap and allows re-linking the same installation
    // to replace its previous device, so do not dead-end here before prepare.
    // R2-C1: if this installation still has an active device, declare a replacement so
    // prepare can proceed at the cap, and have the wallet sign that device's KEY_REVOKE.
    const resetRequiresRevocation = requiresResetRevocation(next.accountId, device.material.deviceId);
    const resetOldAlreadyRevoked =
      (resetRelink?.accountId === next.accountId &&
        resetRelink.deviceId === device.material.deviceId &&
        resetRelink.oldAlreadyRevoked === true) ||
      readLocal("gram-device-reset-old:" + next.accountId) === device.material.deviceId;
    let replaceCandidate: Awaited<ReturnType<typeof lookupReplaceCandidate>>;
    if (resetOldAlreadyRevoked || explicitResetChoice(next.accountId, device.material.deviceId)) {
      replaceCandidate = null;
    } else if (resetRequiresRevocation && apiUrl && installationId()) {
      const response = await fetchImpl(
        apiUrl.replace(/\/$/, "") + "/v1/devices/replace-candidate?account=" + encodeURIComponent(next.accountId),
      );
      if (!response.ok) throw new Error("Couldn't check the previous device. Try linking again.");
      const candidate = (await response.json()) as { deviceId?: string | null; deviceSigningKeyHex?: string };
      replaceCandidate =
        candidate.deviceId && candidate.deviceSigningKeyHex
          ? { deviceId: candidate.deviceId, deviceSigningKeyHex: candidate.deviceSigningKeyHex }
          : null;
    } else {
      replaceCandidate = await lookupReplaceCandidate(next.accountId);
    }
    let prepared: Awaited<ReturnType<typeof api.client.devicesPrepare>>;
    try {
      prepared = await api.client.devicesPrepare({
        account: next.accountId,
        devicePk: devicePkB64(device),
      });
    } catch (cause) {
      if (!(replaceCandidate && cause instanceof ApiError && cause.status === 409) || !apiUrl) throw cause;
      const response = await fetchImpl(`${apiUrl.replace(/\/$/, "")}/v1/devices/prepare`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-gram-replace-device": "1" },
        body: JSON.stringify({ account: next.accountId, devicePk: devicePkB64(device) }),
      });
      if (!response.ok) throw cause;
      prepared = (await response.json()) as typeof prepared;
    }
    rememberDirectoryTopic(prepared.dirTopic);
    inboxTopic = prepared.inboxTopic;
    const account = await mirror.getAccount(next.accountId);
    if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
      throw new Error("This account key type cannot sign a Gram device binding.");
    }
    let signed: { signatureMapB64url: string };
    try {
      signed = await signWalletBindingTemplate(next, prepared.template);
    } catch (cause) {
      if (!isStale(epoch, next.accountId)) {
        deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
        deviceLinkRejected = { epoch, accountId: next.accountId };
      }
      if (cause instanceof Error && /signature Gram could not normalize/i.test(cause.message)) {
        throw cause;
      }
      throw new Error(DEVICE_LINK_REQUIRED_MESSAGE);
    }
    const keyType = account.keyType === "ED25519" ? "ed25519" : "ecdsa";
    let replaceRevokeEnvelope: string | undefined;
    if (replaceCandidate && replaceCandidate.deviceId !== device.material.deviceId) {
      replaceRevokeEnvelope = await signReplacementRevoke(
        next,
        next.accountId,
        replaceCandidate,
        prepared.dirTopic,
        keyType,
      );
    }
    if (
      resetRequiresRevocation &&
      replaceCandidate &&
      replaceCandidate.deviceId !== device.material.deviceId &&
      !replaceRevokeEnvelope
    ) {
      if (!isStale(epoch, next.accountId)) {
        deviceBindRequired = true;
        markAccountNeedsResign(next.accountId, true);
      }
      throw new Error("Sign the previous device's revocation in your wallet to finish linking this device.");
    }
    if (resetRequiresRevocation && isStale(epoch, next.accountId)) return;
    const approved: PendingDeviceRegistration = {
      accountId: next.accountId,
      deviceId: device.material.deviceId,
      text: prepared.template,
      sig: signed.signatureMapB64url,
      keyType,
      ...(replaceRevokeEnvelope ? { replaceRevokeEnvelope } : {}),
      ...(resetRequiresRevocation ? { resetRequiresRevocation: true } : {}),
    };
    if (!isStale(epoch, next.accountId)) pendingDeviceRegistration = approved;
    try {
      await registerApprovedBinding(api, approved);
    } catch (cause) {
      if (!isStale(epoch, next.accountId)) {
        deviceBindRequired = true; if (session) markAccountNeedsResign(session.accountId, true);
        if (cause instanceof ApiError && pendingDeviceRegistration === approved) {
          pendingDeviceRegistration = null;
        }
      }
      throw cause;
    }
    if (!isStale(epoch, next.accountId)) {
      if (pendingDeviceRegistration === approved) pendingDeviceRegistration = null;
      deviceBindRequired = false;
      deviceLinkRejected = null;
    }
  }

  /**
   * Single-flight per (accountId, generation): concurrent callers (App restore,
   * Connect, Chats, 401 DEVICE_NOT_ACTIVE recovery) share ONE prepare + signMessage,
   * so HashPack is never prompted twice in parallel.
   */
  async function bindDeviceWithRevokeRecovery(
    next: HederaWalletSession,
    epoch: number,
    interactive = true,
    explicit = false,
  ): Promise<StoredDevice> {
    const key = String(epoch) + ":" + next.accountId;
    const existing = bindInFlight;
    if (existing && existing.key === key) {
      if (existing.interactive || !interactive) {
        try {
          return await existing.promise;
        } catch (cause) {
          // An explicit user action may retry after the shared attempt was rejected.
          if (
            explicit &&
            interactive &&
            deviceLinkCoolingDown(epoch, next.accountId) &&
            bindInFlight !== existing
          ) {
            return bindDeviceWithRevokeRecovery(next, epoch, interactive, explicit);
          }
          throw cause;
        }
      }
      // Interactive caller arrived while a passive check is running: wait for it,
      // then link interactively only if linking is still required.
      try {
        const device = await existing.promise;
        if (!deviceBindRequired) return device;
      } catch (cause) {
        if (!(cause instanceof PassiveDeviceLinkRequired)) throw cause;
      }
      if (isStale(epoch, next.accountId)) return storedDevice!;
      if (bindInFlight && bindInFlight !== existing && bindInFlight.key === key) {
        return bindInFlight.promise;
      }
    }
    const entry = {
      key,
      interactive,
      promise: null as unknown as Promise<StoredDevice>,
    };
    entry.promise = bindDeviceUncoalesced(next, epoch, interactive, explicit).finally(() => {
      if (bindInFlight === entry) bindInFlight = null;
    });
    bindInFlight = entry;
    return entry.promise;
  }

  /** Load the stored device, or create one only when the store is really empty. */
  async function obtainDevice(store: KeyStore, accountId: string, epoch: number): Promise<StoredDevice> {
    try {
      const loadedGeneration = await (store as DeviceKeyStore).readConversationReset?.();
      let device = await loadDevice(store, accountId);
      if (!device) {
        device = await createDevice(accountId);
        await saveDevice(store, device);
      }
      await finishConversationCleanup(accountId, device.material.deviceId);
      if (!isStale(epoch, accountId)) {
        if (
          (store as DeviceKeyStore).readConversationReset &&
          (!conversationResetGenerations.has(accountId) ||
            !storedDevice ||
            storedDevice.material.account !== accountId ||
            storedDevice.material.deviceId !== device.material.deviceId)
        ) {
          conversationResetGenerations.set(accountId, loadedGeneration);
        }
        clearDeviceLoadFailedOnly(accountId);
        rememberLocalDevice(accountId, device.material.deviceId);
      }
      return device;
    } catch (cause) {
      if (cause instanceof DeviceLoadError && !isStale(epoch, accountId)) {
        setDeviceLoadFailed(accountId, true);
      }
      throw cause;
    }
  }

  async function bindDeviceUncoalesced(
    next: HederaWalletSession,
    epoch: number,
    interactive: boolean,
    explicit: boolean,
  ): Promise<StoredDevice> {
    const deviceStore = keyStoreFor(next.accountId + ":device");
    let device = storedDevice;
    if (!device) {
      device = await obtainDevice(deviceStore, next.accountId, epoch);
      if (isStale(epoch, next.accountId)) return device;
      storedDevice = device;
      const loadedEngine = await createMlsEngine(device);
      if (isStale(epoch, next.accountId)) return device;
      engine = loadedEngine;
    }
    try {
      await bindDeviceIfNeeded(next, device, interactive, explicit);
      return device;
    } catch (cause) {
      if (!(cause instanceof RevokedDeviceError) || cause.code !== "REVOKED_DEVICE") throw cause;
      if (isStale(epoch, next.accountId)) return device;
      const expected = await readDeviceRecord(deviceStore);
      const persisted = await loadDevice(deviceStore, next.accountId);
      if (isStale(epoch, next.accountId)) return device;
      if (!persisted || persisted.material.deviceId !== device.material.deviceId) {
        throw new Error("The stored device changed. Try again before resetting it.");
      }
      const fresh = await createDevice(next.accountId);
      await saveDevice(deviceStore, fresh, {
        replace: true,
        expected: { value: expected },
        beforeSave: () => {
          if (isStale(epoch, next.accountId)) {
            throw new Error("The active account changed. This device was not reset.");
          }
        },
      });
      publishDeviceChange(next.accountId, fresh.material.deviceId);
      if (isStale(epoch, next.accountId)) return fresh;
      storedDevice = fresh;
      const freshEngine = await createMlsEngine(fresh);
      if (isStale(epoch, next.accountId)) return fresh;
      engine = freshEngine;
      resetDirectoryState();
      await bindDeviceIfNeeded(next, fresh, interactive, explicit);
      return fresh;
    }
  }

  async function pollInboxInternal(interactive: boolean, options?: { skipPendingDms?: boolean }): Promise<AccountId[]> {
      const current = session;
      const mls = engine;
      if (!current || !mls) return [];
      const epoch = lifecycle;
      const stale = () => isStale(epoch, current.accountId);
      if (apiSession && !apiSession.tokens?.access && deviceBindRequired) return [];
      await syncDirectory();
      if (stale()) return [];
      const inbox =
        inboxTopic ?? localStorage.getItem(accountStorageKey(INBOX_KEY, current.accountId));
      if (!inbox || !apiSession) return [];
      const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, current.accountId, {});
      const after = cursors[inbox] ?? 0;
      const messages = await readTopic(inbox, after, interactive);
      if (stale()) return [];
      const opened: AccountId[] = [];
      let cursor = after;
      for (const message of messages) {
        cursor = Math.max(cursor, message.lastSeq);
        const envelope = decodeEnvelope(message.payload);
        if (!envelope || envelope.kind !== EnvelopeKind.MLS_WELCOME) continue;
        try {
          if (apiSession) {
            for (const account of accountsFromWelcomeBody(envelope.body)) {
              watchedAccounts.add(account);
            }
            await syncDirectory();
            if (stale()) return opened;
          }
          const state = await mls.joinWelcome(
            envelope.body,
            mls.directory.asOfAt(message.consensusTimestamp),
          );
          if (stale()) return opened;
          const topicId = readWelcomeTopic(envelope.body);
          if (!topicId) continue;
          const members = accountsFromState(state);
          const others = members.filter((account) => account !== current.accountId);
          const findExisting = (records: GroupRecord[]) =>
            records.find((item) => item.topicId === topicId);
          const existing =
            findExisting([...groups.values()]) ??
            findExisting(readAccountJson<GroupRecord[]>(GROUP_KEY, current.accountId, []));
          if (stale()) return opened;
          if (!existing && members.length <= 2) {
            const peer =
              members.length === 1 && members[0] === current.accountId
                ? current.accountId
                : (others[0] ?? peerAccountFromState(state, current.accountId));
            if (!peer) continue;
            const prev = threads.get(peer);
            // Never allow a Welcome to hijack an existing DM to a different topic.
            if (prev && isRemoteTopicId(prev.topicId) && prev.topicId !== topicId) {
              continue;
            }
            if (prev?.mls) {
              if (sameGroupId(prev.mls, state)) {
                if (prev.mls.groupContext.epoch >= state.groupContext.epoch) continue;
              } else if (peer === current.accountId || hasActivePeerLeaf(prev.mls, peer)) {
                // Never replace a working DM group while the peer still has an active leaf in it.
                continue;
              }
            }
            const thread = {
              topicId,
              mls: state,
              cursor: prev?.mls ? prev.cursor : 0,
              startedAt: prev?.startedAt ?? message.consensusTimestamp,
            };
            const starts = readAccountJson<Record<string, string>>(
              THREAD_START_KEY,
              current.accountId,
              {},
            );
            if (!starts[topicId]) {
              starts[topicId] = thread.startedAt;
              writeAccountJson(THREAD_START_KEY, current.accountId, starts);
            }
            threads.set(peer, thread);
            await persistThread(peer, thread);
            if (stale()) return opened;
            const stored = readAccountJson<Record<string, string>>(
              THREAD_KEY,
              current.accountId,
              {},
            );
            stored[peer] = topicId;
            writeAccountJson(THREAD_KEY, current.accountId, stored);
            opened.push(peer);
            continue;
          }
          const welcomeName = `Group with ${others.join(", ")}`;
          // The server sync (GET /v1/conversations) may already have added this group
          // under the server conversation id before its Welcome was processed. Reuse
          // that record (by topicId) instead of creating a duplicate UUID group.
          const group: GroupRecord = existing
            ? {
                ...existing,
                // Upgrade the server-sync placeholder name; keep any real local name.
                name: isPlaceholderGroupName(existing.name, topicId)
                  ? welcomeName
                  : existing.name,
                members: [...new Set([...existing.members, ...members])],
              }
            : {
                id: newConversationId(),
                name: welcomeName,
                topicId,
                owner: others[0] ?? current.accountId,
                members,
                kind: "group",
              };
          if (stale()) {
            // Keep the joined group for this account's next login, without touching
            // the shared maps now owned by another account (or cleared by logout).
            mergeStoredGroups(current.accountId, [group]);
            return opened;
          }
          hydrateLocalGroups(current.accountId);
          groups.set(group.id, group);
          persistGroups(current.accountId);
          const prevGroupThread = threads.get(`group:${group.id}`);
          if (
            prevGroupThread &&
            isRemoteTopicId(prevGroupThread.topicId) &&
            prevGroupThread.topicId !== topicId
          ) {
            continue;
          }
          if (prevGroupThread?.mls) {
            if (!sameGroupId(prevGroupThread.mls, state)) continue;
            if (prevGroupThread.mls.groupContext.epoch >= state.groupContext.epoch) continue;
          }
          const groupThread = {
            topicId,
            mls: state,
            cursor: prevGroupThread?.mls ? prevGroupThread.cursor : 0,
            startedAt: prevGroupThread?.startedAt ?? message.consensusTimestamp,
          };
          const starts = readAccountJson<Record<string, string>>(
            THREAD_START_KEY,
            current.accountId,
            {},
          );
          if (!starts[topicId]) {
            starts[topicId] = groupThread.startedAt;
            writeAccountJson(THREAD_START_KEY, current.accountId, starts);
          }
          threads.set(`group:${group.id}`, groupThread);
          await persistThread(`group:${group.id}`, groupThread);
          if (stale()) return opened;
          opened.push(group.id);
        } catch {
          // Ignore Welcomes for another device or already-joined groups.
        }
      }
      if (stale()) return opened;
      cursors[inbox] = cursor;
      writeAccountJson(CURSOR_KEY, current.accountId, cursors);
      topicSync?.update(watchedTopics());
      if (opened.length > 0) emitThreadPeers(current.accountId);
      if (!stale()) {
        void maintainKeyPackages(epoch, current.accountId);
        void retryPendingGroupMembersInternal(epoch, current.accountId);
      }
      if (!options?.skipPendingDms && session && apiSession) {
        void syncPendingDmsInternal(lifecycle, session.accountId, apiSession, false);
      }
      return opened;
  }

  async function openSelfInternal(explicit: boolean): Promise<{ topicId: string | null; status: string }> {
      if (openingSelf) return openingSelf;
      openingSelf = (async () => {
        const current = requireSession();
        const existing = threads.get(current.accountId);
        if (existing?.mls) {
          const ready = await upgradeSelfTopic(current.accountId, existing, explicit);
          return { topicId: ready.topicId, status: "Saved Notes ready." };
        }
        const mls = requireEngine();
        const opened = await mls.createGroup([]);
        let topicId =
          existing?.topicId && isRemoteTopicId(existing.topicId)
            ? existing.topicId
            : `self:${current.accountId}`;
        if (!isRemoteTopicId(topicId)) {
          topicId = (await createSelfConversationTopic(current.accountId, explicit)) ?? topicId;
        }
        const thread = {
          topicId,
          mls: opened.state,
          cursor: existing?.cursor ?? 0,
          startedAt: existing?.startedAt ?? nowConsensusTimestamp(),
        };
        await persistSelfThread(current.accountId, thread);
        return { topicId, status: `Opened Saved Notes for ${current.accountId}.` };
      })();
      try {
        return await openingSelf;
      } finally {
        openingSelf = null;
      }
  }


  const pendingDmFlushes = new Map<string, Promise<void>>();
  let lastPendingDmSyncAt = 0;
  let readyPromise: Promise<void> | null = null;
  let priorityRestoreKey: string | null = null;

  function pendingBubble(accountId: AccountId, peer: AccountId, item: QueuedPendingMessage): ChatBubble {
    const failed = readPendingUpsertFailures(accountId).includes(peer);
    return pendingMessageToBubble(accountId, item, { queueFailed: failed });
  }

  /**
   * POST /flushed for a row this device delivered. On a transient failure, keep a
   * per-account marker so the next sync retries it. 404 means already flushed,
   * expired, or gone: nothing left to retry.
   */
  async function markServerPendingFlushed(
    accountId: AccountId,
    peer: AccountId,
    serverId: string,
  ): Promise<void> {
    if (!apiSession?.tokens?.access) {
      addPendingFlushedMarker(accountId, { id: serverId, peer });
      return;
    }
    try {
      await apiSession.client.pendingDmsFlushed(serverId);
      removePendingFlushedMarker(accountId, serverId);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        removePendingFlushedMarker(accountId, serverId);
        return;
      }
      addPendingFlushedMarker(accountId, { id: serverId, peer });
    }
  }

  /** Retry /flushed calls that failed earlier, only for rows this device marked delivered. */
  async function retryPendingFlushedMarkers(
    epoch: number,
    accountId: AccountId,
    serverOutgoing: readonly PendingDmOutgoing[] | null,
  ): Promise<void> {
    for (const marker of readPendingFlushedMarkers(accountId)) {
      if (isStale(epoch, accountId)) return;
      if (serverOutgoing && !serverOutgoing.some((row) => row.id === marker.id)) {
        // Row no longer active on the server (flushed elsewhere or expired).
        removePendingFlushedMarker(accountId, marker.id);
        continue;
      }
      await markServerPendingFlushed(accountId, marker.peer, marker.id);
    }
  }

  async function flushPendingDmForPeer(
    epoch: number,
    accountId: AccountId,
    peer: AccountId,
    serverId: string | null,
  ): Promise<void> {
    const key = `${accountId}:${peer}`;
    const existingFlush = pendingDmFlushes.get(key);
    if (existingFlush) return existingFlush;

    // Cross-tab single flight: Web Locks keyed per account and peer. Tabs without
    // navigator.locks fall back to the in-tab map plus stable message ids.
    const task = withCrossTabLock(pendingDmFlushLockName(accountId, peer), () =>
      flushPendingDmForPeerLocked(epoch, accountId, peer, serverId),
    );

    pendingDmFlushes.set(key, task);
    try {
      await task;
    } finally {
      if (pendingDmFlushes.get(key) === task) pendingDmFlushes.delete(key);
    }
  }

  async function flushPendingDmForPeerLocked(
    epoch: number,
    accountId: AccountId,
    peer: AccountId,
    serverId: string | null,
  ): Promise<void> {
      if (isStale(epoch, accountId)) return;
      let queueMap: PendingDmQueueMap;
      try {
        // Reload inside the lock so a flush finished by another tab is observed.
        queueMap = await loadPendingDmQueue(accountId);
      } catch {
        // Decrypt failure: fail closed, leave ciphertext untouched.
        return;
      }
      if (isStale(epoch, accountId)) return;
      const queued = queueMap[peer] ?? [];
      if (queued.length === 0) {
        // Queue lives on another device of the sender; do not call /flushed from here.
        // Exception: this device delivered the queue earlier but /flushed failed.
        const marker = readPendingFlushedMarkers(accountId).find((m) => m.peer === peer);
        if (marker) await markServerPendingFlushed(accountId, peer, marker.id);
        return;
      }

      const opened = await openPeerInternal(peer, false);
      if (isStale(epoch, accountId) || !opened.topicId) return;
      await restoreMlsIfMissing(peer);
      const thread = threads.get(peer);
      if (!thread?.mls) return;
      await syncDirectory();
      if (isStale(epoch, accountId)) return;
      assertLocalDeviceActive();
      await syncThreadDevices(peer, false);
      if (isStale(epoch, accountId)) return;
      const mls = requireEngine();

      const sentIds: string[] = [];
      const deliveredBubbles: ChatBubble[] = [];
      for (const item of queued) {
        if (isStale(epoch, accountId)) break;
        const previous = thread.mls;
        const encrypted = await mls.encryptBytes(
          thread.mls,
          encodeTextMessage(item.text, { id: item.id, sentAt: item.sentAt }),
        );
        thread.mls = encrypted.state;
        try {
          await submitEnvelope(thread.topicId, encrypted.envelope, false);
          await persistThread(peer, thread);
          sentIds.push(item.id);
          deliveredBubbles.push({
            id: item.id,
            from: accountId,
            text: item.text,
            sentAt: item.sentAt,
            pending: false,
          });
        } catch {
          thread.mls = previous;
          break;
        }
      }

      if (sentIds.length === 0) return;
      rememberBubbles(accountId, peer, deliveredBubbles);
      const remaining = await removePendingDmMessages(accountId, peer, sentIds);
      if (isStale(epoch, accountId)) return;

      if (remaining.length === 0) {
        const rowId =
          serverId ??
          getPendingDmsSnapshot().outgoing[peer]?.id ??
          null;
        if (rowId) {
          await markServerPendingFlushed(accountId, peer, rowId);
        }
        setPendingUpsertFailure(accountId, peer, false);
        clearOutgoingPendingForPeer(accountId, peer, []);
      } else {
        clearOutgoingPendingForPeer(accountId, peer, remaining);
      }
      emitThreadPeers(accountId);
      notifyRealtime();
  }

  /**
   * Re-register server metadata for locally queued peers that have no active
   * server row (upsert failed earlier, or the row was evicted by the recipient
   * cap / expired). Returns peers whose upsert succeeded and are ready.
   */
  async function reupsertLocalPendingPeers(
    epoch: number,
    accountId: AccountId,
    api: GramApiSession,
    localQueue: PendingDmQueueMap,
    serverOutgoing: readonly PendingDmOutgoing[],
  ): Promise<Map<AccountId, string>> {
    const ready = new Map<AccountId, string>();
    const serverPeers = new Set(serverOutgoing.map((row) => row.recipient));
    for (const [peer, list] of Object.entries(localQueue)) {
      if (isStale(epoch, accountId) || apiSession !== api) return ready;
      if (list.length === 0 || serverPeers.has(peer)) continue;
      try {
        const res = await api.client.pendingDmsUpsert({
          recipient: peer,
          count: Math.min(50, Math.max(1, list.length)),
        });
        setPendingUpsertFailure(accountId, peer, false);
        recordOutgoingPendingMessage(accountId, peer, list[0]!, res.pending);
        if (res.pending.recipientReady) ready.set(peer, res.pending.id);
      } catch {
        setPendingUpsertFailure(accountId, peer, true);
      }
    }
    return ready;
  }

  async function syncPendingDmsInternal(
    epoch: number,
    accountId: AccountId,
    api: GramApiSession | null,
    force = false,
  ): Promise<void> {
    if (isStale(epoch, accountId)) return;
    const now = Date.now();
    if (!force && now - lastPendingDmSyncAt < 3500) return;
    lastPendingDmSyncAt = now;

    let localQueue: PendingDmQueueMap = {};
    let queueLocked = false;
    try {
      localQueue = await loadPendingDmQueue(accountId);
    } catch {
      queueLocked = true;
    }
    if (isStale(epoch, accountId)) return;
    setLocalPendingQueueSnapshot(accountId, localQueue);
    setPendingQueueLocked(accountId, queueLocked);

    if (!api || !api.tokens?.access) return;
    try {
      const listed = await api.client.pendingDmsList();
      if (isStale(epoch, accountId) || apiSession !== api) return;
      setServerPendingDmsSnapshot(accountId, listed.outgoing, listed.incoming);

      await retryPendingFlushedMarkers(epoch, accountId, listed.outgoing);
      if (isStale(epoch, accountId)) return;

      const reupsertedReady = queueLocked
        ? new Map<AccountId, string>()
        : await reupsertLocalPendingPeers(epoch, accountId, api, localQueue, listed.outgoing);
      if (isStale(epoch, accountId)) return;

      // Flush targets: ready server outgoing rows, plus locally queued peers
      // (which may have no server row). openPeerInternal re-checks the verified
      // binding and KeyPackage, so a not-yet-ready peer is simply left queued.
      const targets = new Map<AccountId, string | null>();
      for (const row of listed.outgoing) {
        if (row.recipientReady) targets.set(row.recipient, row.id);
      }
      for (const [peer, id] of reupsertedReady) targets.set(peer, id);
      if (!queueLocked) {
        for (const [peer, list] of Object.entries(localQueue)) {
          if (list.length === 0 || targets.has(peer)) continue;
          const serverRow = listed.outgoing.find((row) => row.recipient === peer);
          if (serverRow && !serverRow.recipientReady) continue;
          targets.set(peer, serverRow?.id ?? null);
        }
      }
      for (const [peer, id] of targets) {
        if (isStale(epoch, accountId)) return;
        await flushPendingDmForPeer(epoch, accountId, peer, id).catch(() => {});
      }
    } catch {
      // Do not fail startup/poll/refresh if pending-dms endpoint is unavailable.
      await retryPendingFlushedMarkers(epoch, accountId, null).catch(() => {});
    }
  }

  async function openPeerInternal(
    peer: AccountId,
    explicit: boolean,
  ): Promise<{ topicId: string | null; status: string }> {
      const parsed = parseAccountId(peer);
      if (!parsed.ok) throw new Error(parsed.message);
      const current = requireSession();
      if (parsed.accountId === current.accountId) return openSelfInternal(explicit);
      const account = await mirror.getAccount(parsed.accountId);
      if (!account) throw new Error(`Account ${parsed.accountId} was not found on Hedera mainnet.`);
      let existing = threads.get(parsed.accountId);
      if (existing && !existing.mls && engine) {
        await restoreMlsIfMissing(parsed.accountId);
        existing = threads.get(parsed.accountId);
      }
      if (!existing?.mls && apiSession) {
        try {
          await pollInboxInternal(true, { skipPendingDms: true });
        } catch {
          // Best-effort: if inbox poll fails, proceed to establish a fresh DM session.
        }
        existing = threads.get(parsed.accountId);
      }
      if (existing?.mls) return { topicId: existing.topicId, status: "Thread ready." };
      if (!apiSession) return { topicId: null, status: MISSING_API_NOTICE };
      watchedAccounts.add(parsed.accountId);
      await syncDirectory();
      const peerActive = activeBindingsForAccount(bindings, revoked, parsed.accountId);
      if (peerActive.length === 0) {
        return {
          topicId: null,
          status: `${parsed.accountId} has not published a verified Gram device binding yet. Ask them to connect on app.usegram.app.`,
        };
      }
      const mls = requireEngine();
      const peerDevices: DeviceMaterial[] = [];
      const inboxes: string[] = [];
      for (const binding of peerActive) {
        const keyPackage = await findPeerKeyPackage(binding, explicit);
        if (!keyPackage) continue;
        peerDevices.push(
          mls.importPeer({
            account: binding.account,
            deviceId: binding.deviceId,
            keyPackage,
          }),
        );
        inboxes.push(binding.inboxTopic);
      }
      if (peerDevices.length === 0) {
        return {
          topicId: null,
          status: `${parsed.accountId} has a verified binding, but no KeyPackage is available yet.`,
        };
      }
      // Also include our own other active verified devices so multi-device DMs decrypt everywhere.
      const seenHpke = new Set<string>([
        encodeBase64Url(mls.device.publicPackage.leafNode.hpkePublicKey),
        ...peerDevices.map((d) => encodeBase64Url(d.publicPackage.leafNode.hpkePublicKey)),
      ]);
      const ownOthers = activeBindingsForAccount(bindings, revoked, current.accountId).filter(
        (b) => b.deviceId !== mls.device.deviceId,
      );
      for (const binding of ownOthers) {
        try {
          const keyPackage = await findPeerKeyPackage(binding, explicit);
          if (!keyPackage) continue;
          const imported = mls.importPeer({
            account: binding.account,
            deviceId: binding.deviceId,
            keyPackage,
          });
          const hpke = encodeBase64Url(imported.publicPackage.leafNode.hpkePublicKey);
          if (seenHpke.has(hpke)) continue;
          seenHpke.add(hpke);
          peerDevices.push(imported);
          inboxes.push(binding.inboxTopic);
        } catch {
          // Do not block opening the DM if a secondary own device has no KeyPackage.
        }
      }
      const dm = await (explicit ? explicitApiClient(apiSession) : apiSession.client).dmsCreate({ peer: parsed.accountId });
      const opened =
        peerDevices.length === 1
          ? await mls.openDirect(peerDevices[0]!)
          : await mls.createGroup(peerDevices);
      await submitEnvelope(dm.topicId, opened.commitEnvelope, explicit);
      const welcome = frameWelcomeForTopic(dm.topicId, opened.welcomeBytes, opened.tree);
      for (const inbox of new Set(inboxes)) {
        await submitEnvelope(inbox, welcome, explicit);
      }
      const thread = {
        topicId: dm.topicId,
        mls: opened.state,
        cursor: 0,
        startedAt: nowConsensusTimestamp(),
      };
      threads.set(parsed.accountId, thread);
      await persistThread(parsed.accountId, thread);
      const stored = readAccountJson<Record<string, string>>(THREAD_KEY, current.accountId, {});
      stored[parsed.accountId] = dm.topicId;
      writeAccountJson(THREAD_KEY, current.accountId, stored);
      const starts = readAccountJson<Record<string, string>>(
        THREAD_START_KEY,
        current.accountId,
        {},
      );
      starts[dm.topicId] = thread.startedAt;
      writeAccountJson(THREAD_START_KEY, current.accountId, starts);
      topicSync?.update(watchedTopics());
      return {
        topicId: dm.topicId,
        status: `Opened a mainnet thread with ${parsed.accountId}.`,
      };
  }

  let deviceReset: object | null = null;

  let deviceChannel: BroadcastChannel | null = null;

  function listenForDeviceChanges(): void {
    if (deviceChannel || typeof BroadcastChannel === "undefined") return;
    try {
      const channel = new BroadcastChannel("gram-device-state-v1");
      (channel as BroadcastChannel & { unref?: () => void }).unref?.();
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { accountId?: unknown; deviceId?: unknown } | null;
        if (!data || typeof data.accountId !== "string" || typeof data.deviceId !== "string") return;
        if (!session || session.accountId !== data.accountId) return;
        if (
          storedDevice?.material.account === data.accountId &&
          storedDevice.material.deviceId === data.deviceId &&
          engine
        ) return;
        const current = session;
        // Drop the old in-memory key immediately and invalidate work started with it.
        discardConversationMemory(data.accountId);
        conversationResetGenerations.delete(data.accountId);
        service.detachAccount?.();
        setDeviceLoadFailed(data.accountId, false);
        void service
          .ensureReady(current, { interactiveDeviceLink: false })
          .catch(() => {
            // Load and recovery errors are shown by the device recovery banner.
          });
      };
      deviceChannel = channel;
    } catch {
      // Older browsers may not support cross-tab notifications.
    }
  }

  function publishDeviceChange(accountId: string, deviceId: string): void {
    listenForDeviceChanges();
    try {
      deviceChannel?.postMessage({ accountId, deviceId });
    } catch {
      // The persisted record remains authoritative.
    }
  }

  function closeDeviceChannel(): void {
    deviceChannel?.close();
    deviceChannel = null;
  }

  async function resetUnreadableDevice(
    requested: WalletSession,
    options: { confirmed: true; isCurrent?: () => boolean; previousDeviceId?: string | null },
  ): Promise<void> {
    if (options?.confirmed !== true) throw new Error("Confirm the device reset first.");
    if (!isHederaWalletSession(requested) || requested.network !== "mainnet") {
      throw new Error("Connected wallet cannot sign Hedera transactions.");
    }
    const accountId = requested.accountId;
    const epoch = lifecycle;
    const revokedDeviceId = getUnverifiedDeviceRevocation(accountId);
    const resetAllowed = () =>
      isDeviceLoadFailed(accountId) ||
      (revokedDeviceId !== null && getUnverifiedDeviceRevocation(accountId) === revokedDeviceId);
    if (isStale(epoch, accountId) || !resetAllowed()) {
      throw new Error("This device doesn't need to be reset.");
    }
    if (deviceReset) throw new Error("A device reset is already in progress.");
    const token = {};
    deviceReset = token;
    const store = keyStoreFor(accountId + ":device") as DeviceKeyStore;
    const selected = options.previousDeviceId;
    const hasChoice = selected !== undefined;
    const check = () => {
      if (isStale(epoch, accountId) || (options.isCurrent && !options.isCurrent())) {
        throw new Error("The active account changed. This device was not reset.");
      }
      if (!resetAllowed()) {
        throw new Error("This device doesn't need to be reset.");
      }
    };
    try {
      if (selected === "") {
        throw new Error("Choose the previous device before resetting this device. This device was not reset.");
      }
      const before = await readDeviceRecord(store);
      const account = await mirror.getAccount(accountId);
      check();
      if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1") || !account.keyHex) {
        throw new Error("Couldn't verify this account's wallet. This device was not reset.");
      }
      // Require the choice before opening the wallet, unless the original device is readable again.
      if (apiUrl) {
        let readable: StoredDevice | null = null;
        try {
          readable = await loadDevice(store, accountId);
        } catch {
          // The unreadable record still needs a choice.
        }
        check();
        if (!readable || hasChoice) {
          const previous = await findResetPreviousDevice(accountId, readable);
          check();
          if (!readable && !hasChoice && previous.ambiguous) {
            throw new Error("Choose the previous device to revoke, or register a new device without revoking. This device was not reset.");
          }
          // Reject an unknown or mismatched selection before the first wallet prompt.
          if (hasChoice && selected !== null) {
            if (previous.row) {
              if (selected !== previous.row.deviceId) {
                throw new Error("The selected previous device doesn't match this browser. This device was not reset.");
              }
            } else if (!previous.active.some((row) => row.deviceId === selected)) {
              throw new Error("The selected previous device is no longer active. This device was not reset.");
            }
          }
        }
      }
      const signedAt = Date.now();
      let text = "";
      let signed: { signatureMapB64url: string };
      try {
        const reset = await signWalletDeviceReset(requested, {
          account: accountId,
          ...(revokedDeviceId ? { deviceId: revokedDeviceId } : {}),
          previousDevice: !hasChoice
            ? { kind: "unspecified" }
            : selected === null
              ? { kind: "none" }
              : { kind: "revoke", deviceId: selected },
          issuedAt: utcStamp(new Date()),
          nonce: nonceHex(),
        });
        text = reset.text;
        signed = reset;
      } catch {
        throw new Error("Wallet approval was not received. This device was not reset.");
      }
      check();
      const verified = await verifyWalletSignature({
        text,
        signatureMapB64url: signed.signatureMapB64url,
        key: { type: account.keyType, keyHex: account.keyHex },
      }).catch(() => false);
      check();
      if (!verified) {
        throw new Error("The wallet signature couldn't be verified. This device was not reset.");
      }
      if (Date.now() - signedAt > 5 * 60 * 1000) {
        throw new Error("The wallet approval expired. This device was not reset.");
      }

      // If the failure was transient, keep the original identity.
      let recovered = false;
      let existingDevice: StoredDevice | null = null;
      try {
        existingDevice = await loadDevice(store, accountId);
        recovered = existingDevice !== null;
      } catch {
        recovered = false;
      }
      check();
      if (revokedDeviceId !== null) {
        if (!existingDevice || existingDevice.material.deviceId !== revokedDeviceId) {
          throw new Error("The stored device changed. Try again before resetting it.");
        }
        const own = await requireApi().client.directoryGet(accountId);
        check();
        const row = own.devices.find((item) => item.deviceId === revokedDeviceId);
        // If the server no longer reports it revoked, preserve the readable device.
        recovered = row?.status !== "revoked";
      }
      if (!recovered) {
        // Don't destroy the local record if the relay can't tell us which old installation to revoke.
        let fallbackRevocation: PendingResetRevocation | null = null;
        let oldAlreadyRevoked = false;
        const fresh = await createDevice(accountId);
        check();
        let explicitChoice = false;
        if (apiUrl) {
          const previous = await findResetPreviousDevice(accountId, existingDevice);
          check();
          let target = previous.row;
          let candidate: Awaited<ReturnType<typeof strictReplaceCandidate>> = null;
          if (!previous.row) {
            // Neither an installation candidate nor a single active device identifies this browser.
            if (!hasChoice) {
              if (previous.ambiguous || previous.active.length > 0) {
                throw new Error("Choose the previous device to revoke, or register a new device without revoking. This device was not reset.");
              }
            } else if (selected !== null) {
              target = previous.active.find((row) => row.deviceId === selected) ?? null;
              if (!target) throw new Error("The selected previous device is no longer active. This device was not reset.");
            }
            explicitChoice = true;
          } else {
            if (hasChoice && selected !== previous.row.deviceId) {
              throw new Error("The selected previous device doesn't match this browser. This device was not reset.");
            }
            // A device already marked revoked needs no second revocation.
            candidate =
              revokedDeviceId !== null && previous.row.deviceId === revokedDeviceId
                ? null
                : await strictReplaceCandidate(accountId);
            check();
          }
          if (target?.status === "revoked") oldAlreadyRevoked = true;
          if (
            target &&
            target.status === "active" &&
            (explicitChoice || !candidate || candidate.deviceId !== target.deviceId)
          ) {
            // The installation replacement endpoint can't revoke this older binding.
            const parsed = parseBindingText(target.binding.text);
            const topic = directoryTopic ?? activeDirectoryTopic ?? parsed?.dirTopic ?? target.hcs.topicId;
            const previousBinding = await verifyResetPreviousDevice({
              mirror,
              directoryTopic: topic,
              account: accountId,
              device: target,
            });
            check();
            if (
              !previousBinding ||
              previousBinding.deviceId !== target.deviceId ||
              (explicitChoice && previousBinding.deviceId !== selected)
            ) {
              throw new Error("Couldn't verify the previous device. This device was not reset.");
            }
            let revokeText = "";
            let revocationSignature: { signatureMapB64url: string };
            try {
              const revoked = await signWalletRevocation(requested, {
                network: "mainnet",
                account: accountId,
                deviceId: previousBinding.deviceId,
                deviceSigningKeyHex: previousBinding.deviceSigningKeyHex,
                dirTopic: previousBinding.dirTopic,
                issuedAt: utcStamp(new Date()),
                nonce: nonceHex(),
              });
              revokeText = revoked.text;
              revocationSignature = revoked;
            } catch {
              throw new Error("The previous device's revocation was not signed. This device was not reset.");
            }
            check();
            const valid = await verifyWalletSignature({
              text: revokeText,
              signatureMapB64url: revocationSignature.signatureMapB64url,
              key: { type: account.keyType, keyHex: account.keyHex },
            }).catch(() => false);
            check();
            if (!valid) {
              throw new Error("The revocation signature couldn't be verified. This device was not reset.");
            }
            fallbackRevocation = {
              newDeviceId: fresh.material.deviceId,
              oldDeviceId: previousBinding.deviceId,
              envelope: encodeBase64Url(
                encodeEnvelope({
                  ver: 1,
                  kind: EnvelopeKind.KEY_REVOKE,
                  offchain: false,
                  body: new Uint8Array(
                    encodeKeyRevokeBody({
                      v: 1,
                      by: "wallet",
                      kt: account.keyType === "ED25519" ? "ed25519" : "ecdsa",
                      text: revokeText,
                      sig: revocationSignature.signatureMapB64url,
                    }),
                  ),
                }),
              ),
            };
          }
        }
        const current = await readDeviceRecord(store);
        check();
        if (!sameDeviceBytes(before, current)) {
          throw new Error("The stored device changed. Try again before resetting it.");
        }

        // Persist recovery metadata first so a reload cannot skip revoking the old device.
        const markerKeys = [
          "gram-device-reset:" + accountId,
          "gram-device-reset-revoke:" + accountId,
          "gram-device-reset-old:" + accountId,
          "gram-device-reset-choice:" + accountId,
          "gram-device-reset-cleanup:" + accountId,
        ];
        const previousMetadata = markerKeys.map((key) => readLocal(key));
        const previousPending = pendingResetRevocations.get(accountId);
        const previousExplicit = explicitResetChoices.get(accountId);
        const previousCleanup = pendingConversationCleanups.get(accountId);
        const restoreMetadata = () => {
          markerKeys.forEach((key, index) => writeLocal(key, previousMetadata[index] ?? null));
          if (previousPending) pendingResetRevocations.set(accountId, previousPending);
          else pendingResetRevocations.delete(accountId);
          if (previousExplicit) explicitResetChoices.set(accountId, previousExplicit);
          else explicitResetChoices.delete(accountId);
          if (previousCleanup) pendingConversationCleanups.set(accountId, previousCleanup);
          else pendingConversationCleanups.delete(accountId);
        };
        const generation = crypto.getRandomValues(new Uint8Array(16));
        const cleanup = { deviceId: fresh.material.deviceId, topics: conversationTopics(accountId) };
        if (apiUrl) {
          writeLocal(markerKeys[0]!, fresh.material.deviceId);
          writeLocal(markerKeys[1]!, fallbackRevocation ? JSON.stringify(fallbackRevocation) : null);
          writeLocal(markerKeys[2]!, oldAlreadyRevoked ? fresh.material.deviceId : null);
          writeLocal(markerKeys[3]!, explicitChoice ? fresh.material.deviceId : null);
          if (fallbackRevocation) pendingResetRevocations.set(accountId, fallbackRevocation);
          else pendingResetRevocations.delete(accountId);
          if (explicitChoice) explicitResetChoices.set(accountId, { deviceId: fresh.material.deviceId });
          else explicitResetChoices.delete(accountId);
        }
        // IndexedDB deletes conversation state atomically with the new device.
        // Other stores retry a cleanup tied to the new device after a successful commit.
        const atomicCleanup = Boolean(store.compareAndSwapBytes);
        if (!atomicCleanup) {
          writeLocal(markerKeys[4]!, JSON.stringify(cleanup));
          pendingConversationCleanups.set(accountId, cleanup);
        } else {
          writeLocal(markerKeys[4]!, null);
          pendingConversationCleanups.delete(accountId);
        }
        try {
          if (apiUrl && explicitChoice && readLocal(markerKeys[3]!) !== fresh.material.deviceId) {
            throw new Error("Couldn't save the device reset choice. This device was not reset.");
          }
          await saveDevice(store, fresh, {
            replace: true,
            repairWrappingKey: true,
            expected: { value: before },
            clearConversations: { accountId, generation },
            beforeSave: check,
          });
        } catch (cause) {
          restoreMetadata();
          throw cause;
        }
        discardConversationMemory(accountId);
        // Drop this account's cached plaintext history and saved notes.
        try {
          localStorage.removeItem(accountStorageKey(BUBBLE_KEY, accountId));
          localStorage.removeItem(accountStorageKey(SELF_BUBBLE_KEY, accountId));
        } catch {
          // Storage may be unavailable; the reset itself already committed.
        }
        if (atomicCleanup) conversationResetGenerations.set(accountId, generation);
        try {
          if (!atomicCleanup) await finishConversationCleanup(accountId, fresh.material.deviceId);
        } catch (cause) {
          if (!isStale(epoch, accountId)) {
            lifecycle += 1;
            authInFlight = null;
            bindInFlight = null;
            engine = null;
            storedDevice = null;
            setDeviceLoadFailed(accountId, false);
          }
          throw cause;
        } finally {
          publishDeviceChange(accountId, fresh.material.deviceId);
          resetRelink = { accountId, deviceId: fresh.material.deviceId, oldAlreadyRevoked };
        }
        if (isStale(epoch, accountId)) return;
        lifecycle += 1;
        authInFlight = null;
        bindInFlight = null;
        pendingDeviceRegistration = null;
        deviceLinkRejected = null;
        deviceBindRequired = false;
        engine = null;
        storedDevice = null;
        setDeviceLoadFailed(accountId, false);
        if (options.isCurrent && !options.isCurrent()) return;
      }
    } finally {
      if (deviceReset === token) deviceReset = null;
    }
    await service.ensureReady(requested, {
      interactiveDeviceLink: true,
      explicitDeviceLink: true,
    });
  }

  async function strictReplaceCandidate(
    accountId: string,
  ): Promise<{ deviceId: string; deviceSigningKeyHex: string } | null> {
    if (!apiUrl || !installationId()) return null;
    const response = await fetchImpl(
      apiUrl.replace(/\/$/, "") + "/v1/devices/replace-candidate?account=" + encodeURIComponent(accountId),
    );
    if (!response.ok) {
      throw new Error("Couldn't check the previous device. This device was not reset.");
    }
    const candidate = (await response.json()) as { deviceId?: string | null; deviceSigningKeyHex?: string };
    return candidate.deviceId && candidate.deviceSigningKeyHex
      ? { deviceId: candidate.deviceId, deviceSigningKeyHex: candidate.deviceSigningKeyHex }
      : null;
  }

  async function findResetPreviousDevice(
    accountId: AccountId,
    existingDevice: StoredDevice | null,
  ): Promise<{ row: DirectoryResponse["devices"][number] | null; active: DirectoryResponse["devices"]; ambiguous: boolean }> {
    const own = await requireApi().client.directoryGet(accountId);
    const active = own.devices.filter((row) => row.status === "active");
    const known =
      existingDevice?.material.deviceId ??
      (storedDevice?.material.account === accountId ? storedDevice.material.deviceId : null) ??
      rememberedLocalDevice(accountId);
    if (known) {
      const row = own.devices.find((item) => item.deviceId === known);
      if (row) return { row, active, ambiguous: false };
    }
    // Never infer which device an unreadable record belonged to.
    return { row: null, active, ambiguous: active.length > 0 };
  }

  function explicitResetChoice(accountId: string, deviceId: string): boolean {
    const memory = explicitResetChoices.get(accountId);
    if (memory?.deviceId === deviceId) return true;
    return readLocal("gram-device-reset-choice:" + accountId) === deviceId;
  }

  async function finishResetRevocation(accountId: string, deviceId: string): Promise<void> {
    let pending = pendingResetRevocations.get(accountId) ?? null;
    if (!pending) {
      const raw = readLocal("gram-device-reset-revoke:" + accountId);
      if (raw) {
        try {
          pending = JSON.parse(raw) as PendingResetRevocation;
        } catch {
          throw new Error("Couldn't read the previous device's pending revocation.");
        }
      }
    }
    if (!pending || pending.newDeviceId !== deviceId || !apiUrl) return;
    const response = await fetchImpl(apiUrl.replace(/\/$/, "") + "/v1/devices/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope: pending.envelope }),
    });
    if (!response.ok) {
      let alreadyRevoked = false;
      if (response.status === 404) {
        const own = await requireApi().client.directoryGet(accountId);
        alreadyRevoked =
          own.devices.find((row) => row.deviceId === pending!.oldDeviceId)?.status === "revoked";
      }
      if (!alreadyRevoked) {
        throw new Error("Couldn't revoke the previous device. Try linking this device again.");
      }
    }
    pendingResetRevocations.delete(accountId);
    writeLocal("gram-device-reset-revoke:" + accountId, null);
  }

  function requiresResetRevocation(accountId: string, deviceId: string): boolean {
    if (resetRelink?.accountId === accountId && resetRelink.deviceId === deviceId) return true;
    try {
      return localStorage.getItem("gram-device-reset:" + accountId) === deviceId;
    } catch {
      return false;
    }
  }

  function clearResetRevocation(accountId: string, deviceId: string): void {
    if (resetRelink?.accountId === accountId && resetRelink.deviceId === deviceId) resetRelink = null;
    try {
      if (localStorage.getItem("gram-device-reset:" + accountId) === deviceId) {
        localStorage.removeItem("gram-device-reset:" + accountId);
      }
    } catch {
      // Storage may be unavailable.
    }
  }

  async function ensureReadyInternal(
    next: WalletSession,
    readyOptions?: EnsureReadyOptions,
  ): Promise<void> {
      const interactiveDeviceLink = readyOptions?.interactiveDeviceLink !== false;
      if (!isHederaWalletSession(next)) {
        throw new Error("Connected wallet cannot sign Hedera transactions.");
      }
      if (deviceReset) {
        // A different account may still take over; the reset itself will then abort.
        if (session?.accountId === next.accountId) {
          throw new Error("A device reset is in progress.");
        }
      }
      listenForDeviceChanges();
      const previousAccount = session?.accountId ?? null;
      const switchingAccount = previousAccount !== null && previousAccount !== next.accountId;
      if (switchingAccount) {
        // Drop the previous account's cryptographic identity before loading the next one.
        disposeChatStateControl();
        engine = null;
        storedDevice = null;
        apiSession?.detach();
        // Invalidate any ensureReady()/authenticate() still running for the previous account.
        lifecycle += 1;
        authInFlight = null;
        bindInFlight = null;
        pendingDeviceRegistration = null;
        deviceLinkRejected = null;
        deviceBindRequired = false;
        // A direct wallet switch (no logout) must drop the previous account's cached
        // friend requests and groups immediately, before any async work, so they can never
        // be shown or re-emitted under the next account if its list refresh fails.
        groups.clear();
        threads.clear();
        threadActivity.clear();
        clearGroupSyncMemory();
        watchedAccounts.clear();
        emitGroups();
        emitEmptyThreadPeers();
        emitThreadActivity();
        pendingDmFlushes.clear();
        lastPendingDmSyncAt = 0;
        emitFriendRequests(EMPTY_FRIEND_REQUESTS);
      }
      const epoch = lifecycle;
      session = next;
      setPendingDmsAccount(next.accountId);
      void loadPendingDmQueue(next.accountId)
        .then((queue) => {
          if (isStale(epoch, next.accountId)) return;
          setLocalPendingQueueSnapshot(next.accountId, queue);
          setPendingQueueLocked(next.accountId, false);
        })
        .catch(() => {
          if (!isStale(epoch, next.accountId)) setPendingQueueLocked(next.accountId, true);
        });
      if (switchingAccount || !engine) {
        threads.clear();
        groups.clear();
        topicConversationIds.clear();
        topicHeadSeq.clear();
      topicHeadSeq.clear();
        clearReceiptsStore();
        threadActivity.clear();
        clearGroupSyncMemory();
        resetDirectoryState();
        topicSync?.stop();
        topicSync = null;
        resetTyping();
        if (!switchingAccount) {
          apiSession?.clear();
        }
        freshApiSession();
        activeDirectoryTopic = directoryTopic;
        inboxTopic = null;
        deviceBindRequired = false;
      }
      // Scope server/invite stores and migrate any legacy un-namespaced keys once into
      // this account's namespace before purging them.
      setActiveServerAccount(next.accountId);
      migrateLegacyKeysForAccount(next.accountId);
      // Restore saved local groups and DM peers immediately so they remain visible even if
      // wallet device-linking or network auth is still pending or fails.
      hydrateLocalGroups(next.accountId);
      emitThreadPeers(next.accountId);
      const deviceStore = keyStoreFor(`${next.accountId}:device`);
      const device = await obtainDevice(deviceStore, next.accountId, epoch);
      if (isStale(epoch, next.accountId)) return;
      storedDevice = device;
      const nextEngine = await createMlsEngine(device);
      if (isStale(epoch, next.accountId)) return;
      engine = nextEngine;
      watchedAccounts.add(next.accountId);
      restoreDirectoryTopic(next.accountId);

      // Restore saved MLS thread state from local storage concurrently (bounded), in
      // parallel with device link / auth / network, instead of one-by-one at the end.
      const localRestore = restoreSavedThreads(epoch, next.accountId).catch(() => {});

      if (apiSession) {
        const api = apiSession;
        try {
          try {
            markStartupStart("device-link");
            try {
            const boundDevice = await bindDeviceWithRevokeRecovery(
            next,
            epoch,
            interactiveDeviceLink,
            interactiveDeviceLink &&
              readyOptions?.explicitDeviceLink === true,
          );
            if (!isStale(epoch, next.accountId) && apiSession === api) {
              storedDevice = boundDevice;
            }
            } finally {
              markStartupEnd("device-link");
            }
          } catch (cause) {
            if (!(cause instanceof PassiveDeviceLinkRequired)) throw cause;
            if (isStale(epoch, next.accountId) || apiSession !== api) return;
            // Continue below so saved local chats still restore without a wallet prompt.
            storedDevice = storedDevice ?? device;
          }
          if (isStale(epoch, next.accountId) || apiSession !== api) return;
          if (!interactiveDeviceLink && deviceBindRequired) {
            // Skip API auth: it can route DEVICE_NOT_ACTIVE back into interactive signing.
          } else {
          await api.authenticate(next.accountId, storedDevice);
          if (isStale(epoch, next.accountId) || apiSession !== api) return;
          if (!api.tokens?.access) throw new Error(AUTH_FAILURE_MESSAGE);
          // Auth succeeded: start realtime and pull friend requests + server groups right
          // away, in parallel, instead of queueing them behind devicesList,
          // key-package upload and directory sync (or the next poll tick).
          startRealtime();
          const startupSync = Promise.all([
            refreshFriendRequestsForEpoch(epoch, next.accountId, api).catch(() => {
              // Do not block wallet login if friend-requests endpoint is unavailable.
            }),
            // Pull groups created on other devices (never throws).
            syncServerGroups(epoch, next.accountId, api, interactiveDeviceLink),
            // Pull communities from GET /v1/servers on every login/cold start so new devices see them.
            syncServerCommunities(epoch, next.accountId, api, interactiveDeviceLink).catch(() => {}),
            // Pull pending DM metadata and flush any newly ready recipients.
            syncPendingDmsInternal(epoch, next.accountId, api, true),
            // Complete any installation-replacement or queued sign-out revokes now that auth is active.
            revokeReplacedInstallationDevice(api).catch(() => {}),
            flushPendingRevokesForAccount(next.accountId, api).catch(() => {}),
          ]);
          const deviceSync = (async () => {
            // Replenish this device's KeyPackage after every successful login, even if
            // devicesList fails, so peers can open DMs with this account.
            const keyPackages = uploadKeyPackages().catch(() => {});
            try {
              const listed = await api.client.devicesList();
              if (isStale(epoch, next.accountId) || apiSession !== api) return;
              const mine = listed.find((item) => item.deviceId === storedDevice!.material.deviceId);
              if (mine) inboxTopic = mine.inboxTopic;
              await syncDirectory();
            } finally {
              await keyPackages;
            }
          })();
          const results = await Promise.allSettled([startupSync, deviceSync]);
          if (isStale(epoch, next.accountId) || apiSession !== api) return;
          const failed = results.find((result) => result.status === "rejected");
          if (failed && failed.status === "rejected") throw failed.reason;
          }
        } catch (cause) {
          if (isStale(epoch, next.accountId)) return;
          if (cause instanceof PassiveDeviceLinkRequired) {
            // Local restore continues.
          } else {
            await localRestore;
            if (isStale(epoch, next.accountId)) return;
            if (isTransientNetworkError(cause)) {
            throw new Error(CONNECTION_INTERRUPTED_MESSAGE);
          }
          throw new Error(apiErrorMessage(cause, "Could not reach the Gram relay API."));
          }
        }
      } else {
        inboxTopic = localStorage.getItem(accountStorageKey(INBOX_KEY, next.accountId));
      }
      if (isStale(epoch, next.accountId)) return;

      if (inboxTopic) {
        localStorage.setItem(accountStorageKey(INBOX_KEY, next.accountId), inboxTopic);
      }

      await localRestore;
      if (isStale(epoch, next.accountId)) return;
      // Groups discovered on the server may not have been part of the local restore.
      await restoreSavedThreads(epoch, next.accountId).catch(() => {});
      if (isStale(epoch, next.accountId)) return;
      // Pending DMs queued earlier for a peer that is on Gram (e.g. an existing DM whose
      // MLS state was not restored yet) can be delivered now that saved threads are back.
      if (apiSession?.tokens?.access) {
        void syncPendingDmsInternal(epoch, next.accountId, apiSession, true).catch(() => {});
      }
      emitGroups();
      emitThreadPeers(next.accountId);
      topicSync?.update(watchedTopics());
      notifyRealtime();
      void resumePendingPaymentsInternal().catch(() => undefined);
    }

  let paymentSendInFlight = false;
  let paymentResumeWatchStarted = false;
  const paymentLookupCursor = new Map<string, number>();

  function paymentBubbleTime(bubble: ChatBubble): number {
    if (bubble.transactionId) {
      try {
        return paymentValidStartMs(bubble.transactionId);
      } catch {
        // Fall through to the message time.
      }
    }
    const stamp = bubble.consensusTimestamp ?? bubble.sentAt;
    const parsed = stamp ? Date.parse(stamp) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function paymentBubbleFromPending(
    pending: {
      transactionId: string;
      tinybars: string;
      from: string;
      to: string;
      bubbleId: string;
      status: string;
      error?: string;
    },
    status: PaymentUiStatus,
    error?: string,
  ): ChatBubble {
    return {
      id: pending.bubbleId,
      from: pending.from,
      amount: formatTinybars(parseTinybarsAmount(pending.tinybars)),
      tinybars: pending.tinybars,
      transactionId: pending.transactionId,
      paymentFrom: pending.from,
      paymentTo: pending.to,
      paymentNetwork: "mainnet",
      paymentStatus: status,
      hashscanUrl: hashscanTransactionUrl(pending.transactionId),
      sending: status === "sending",
      paymentRetryable: status === "failed",
      ...(error ? { paymentError: error } : {}),
    };
  }

  async function announcePaymentInternal(
    peer: string,
    transactionId: string,
    tinybars: bigint,
    status: "pending" | "confirmed" | "failed",
  ): Promise<void> {
    const current = requireSession();
    const pending = getPendingPayment(current.accountId, transactionId);
    if (pending?.posted && status === "pending") return;
    const thread = threads.get(peer);
    if (!thread?.mls) {
      if (status === "pending") {
        throw withPaymentOutcome("Encrypted chat is not ready. The payment was not sent.", "unsent");
      }
      return;
    }
    await syncDirectory();
    assertLocalDeviceActive();
    await syncThreadDevices(peer, true);
    const mls = requireEngine();
    const previous = thread.mls;
    const encrypted = await mls.encryptBytes(
      thread.mls,
      encodePaymentMessage(transactionId, tinybars, pending?.bubbleId, {
        from: current.accountId,
        to: peer,
        network: "mainnet",
        status,
      }),
    );
    thread.mls = encrypted.state;
    try {
      await submitEnvelope(thread.topicId, encrypted.envelope, true);
      await persistThread(peer, thread);
      if (status === "pending") markPaymentPosted(current.accountId, transactionId);
    } catch (cause) {
      thread.mls = previous;
      throw cause;
    }
  }

  function noteOutgoingPaymentConfirmed(
    accountId: string,
    peer: string,
    transactionId: string,
    from: string,
  ): void {
    if (!peer) return;
    if (from !== accountId) {
      markPaymentConfirmed(accountId, transactionId, peer);
      return;
    }
    const alreadyConfirmed = hasConfirmedPayment(accountId, transactionId);
    const unresolved = listUncertainPayments(accountId, peer).some(
      (row) => !row.resolved && row.transactionId === transactionId,
    );
    markPaymentConfirmed(accountId, transactionId, peer);
    if (!alreadyConfirmed || unresolved) consumePaymentConfirmGeneration(accountId, peer);
  }

  async function finalizeConfirmedPayment(
    peer: string,
    transactionId: string,
    tinybars: bigint,
    receiptConsensus: string | null,
  ): Promise<ChatBubble> {
    const current = requireSession();
    const epoch = paymentEpoch;
    const accountCleared = () =>
      paymentEpoch !== epoch ||
      session?.accountId !== current.accountId ||
      localStorage.getItem(`gram-pending-payments:${current.accountId}`) === null &&
        localStorage.getItem(`gram-bubbles:${current.accountId}`) === null;
    if (accountCleared()) {
      throw withPaymentOutcome("Payment NOT sent. The account was signed out.", "unsent");
    }
    if (receiptConsensus) {
      const redemptionKey = paymentRedemptionKey(transactionId, receiptConsensus);
      if (!redeemedPayments(current.accountId).has(redemptionKey)) {
        rememberPayment(current.accountId, redemptionKey);
      }
    }
    noteOutgoingPaymentConfirmed(current.accountId, peer, transactionId, current.accountId);
    clearUncertainPayment(current.accountId, transactionId);
    clearUnresolvedOverflow(current.accountId, peer, transactionId);
    if (
      listPendingPayments(current.accountId).some(
        (row) => row.transactionId === transactionId && row.acceptedResend,
      )
    ) {
      clearUnresolvedOverflow(current.accountId, peer);
    }
    updatePendingPayment(current.accountId, transactionId, { status: "confirmed", confirmed: true });
    try {
      await announcePaymentInternal(peer, transactionId, tinybars, "confirmed");
    } catch {
      // Chat announce can retry on resume; the HBAR transfer itself is already final.
    }
    if (accountCleared()) {
      throw withPaymentOutcome("Payment NOT sent. The account was signed out.", "unsent");
    }
    const pending = getPendingPayment(current.accountId, transactionId);
    const bubble = paymentBubbleFromPending(
      pending ?? {
        transactionId,
        tinybars: tinybars.toString(),
        from: current.accountId,
        to: peer,
        bubbleId: transactionId,
        status: "confirmed",
      },
      "confirmed",
    );
    return upsertPaymentBubble(current.accountId, peer, bubble);
  }

  async function resumePendingPaymentsInternal(): Promise<void> {
    const current = session;
    if (!current) return;
    const epoch = paymentEpoch;
    const resumeCleared = () =>
      paymentEpoch !== epoch ||
      session?.accountId !== current.accountId ||
      (localStorage.getItem(`gram-pending-payments:${current.accountId}`) === null &&
        localStorage.getItem(`gram-bubbles:${current.accountId}`) === null);
    if (!paymentResumeWatchStarted) {
      paymentResumeWatchStarted = true;
      watchPaymentResume(() => {
        void resumePendingPaymentsInternal().catch(() => undefined);
      });
    }
    for (const pending of listResumablePendingPayments(current.accountId)) {
      const verified = await pollPaymentConfirmation({
        mirror,
        claim: {
          transactionId: pending.transactionId,
          tinybars: pending.tinybars,
          from: pending.from,
          to: pending.to,
          network: pending.network,
        },
        timeoutMs: 8_000,
      });
      if (resumeCleared()) return;
      if (verified.status === "confirmed") {
        await finalizeConfirmedPayment(
          pending.conversation,
          pending.transactionId,
          parseTinybarsAmount(pending.tinybars),
          verified.receipt.consensusTimestamp,
        );
        continue;
      }
      if (verified.status === "failed") {
        updatePendingPayment(current.accountId, pending.transactionId, {
          status: "failed",
          error: verified.reason,
        });
        upsertPaymentBubble(
          current.accountId,
          pending.conversation,
          { ...paymentBubbleFromPending(pending, "failed", verified.reason), paymentRetryable: true },
        );
        continue;
      }
      if (verified.status === "unverified" && !paymentMayHaveExpired(pending.transactionId)) {
        upsertPaymentBubble(
          current.accountId,
          pending.conversation,
          paymentBubbleFromPending(pending, "unverified", verified.reason),
        );
        continue;
      }
      if (paymentOrphanMayHaveFailed(pending.transactionId)) {
        let receipt: Awaited<ReturnType<MirrorClient["getTransaction"]>> | undefined;
        try {
          receipt = await mirror.getTransaction(pending.transactionId);
        } catch {
          receipt = undefined;
        }
        if (resumeCleared()) return;
        if (receipt === null) {
          rememberUncertainPayment(
            current.accountId,
            {
              peer: pending.conversation,
              transactionId: pending.transactionId,
              tinybars: pending.tinybars,
              createdAt: paymentValidStartMs(pending.transactionId),
            },
            Date.now() - PAYMENT_UNCERTAIN_RETENTION_MS,
          );
          updatePendingPayment(current.accountId, pending.transactionId, {
            status: "uncertain",
            error: PAYMENT_ORPHAN_UNCERTAIN_MESSAGE,
          });
          upsertPaymentBubble(
            current.accountId,
            pending.conversation,
            {
              ...paymentBubbleFromPending(pending, "uncertain", PAYMENT_ORPHAN_UNCERTAIN_MESSAGE),
              paymentRetryable: true,
            },
          );
          continue;
        }
      }
      updatePendingPayment(current.accountId, pending.transactionId, { status: "confirming" });
      upsertPaymentBubble(
        current.accountId,
        pending.conversation,
        paymentBubbleFromPending(pending, "confirming", PAYMENT_TIMEOUT_MESSAGE),
      );
    }
  }

  async function guardUncertainPayments(
    accountId: string,
    peer: string,
    confirmResend: boolean,
  ): Promise<{ transactionId: string; tinybars: bigint; status?: PaymentUiStatus; bubble?: ChatBubble } | null> {
    const since = Date.now() - PAYMENT_UNCERTAIN_RETENTION_MS;
    const found = new Map<string, { transactionId: string; tinybars: string }>();
    for (const row of listUncertainPayments(accountId, peer, since)) {
      if (row.resolved) continue;
      found.set(row.transactionId, row);
    }
    if (peerHasUnresolvedOverflow(accountId, peer) && found.size === 0 && !confirmResend) {
      const overflowAmount = overflowPaymentAmount(accountId, peer);
      throw Object.assign(
        new Error(
          paymentUncertainConfirmMessage(
            overflowAmount ? formatTinybars(parseTinybarsAmount(overflowAmount)) : undefined,
          ),
        ),
        {
          paymentFailure: PAYMENT_RESEND_CONFIRM,
          paymentConfirmToken: paymentConfirmGeneration(accountId, peer),
        },
      );
    }
    for (const pending of listPendingPayments(accountId)) {
      if (pending.conversation !== peer || pending.replacedBy) continue;
      if (pending.status === "confirmed" || pending.status === "rejected") continue;
      if (pending.status === "failed" && pending.error !== PAYMENT_ORPHAN_UNCERTAIN_MESSAGE) continue;
      if (
        (pending.status === "pending" || pending.status === "confirming") &&
        !paymentMayHaveExpired(pending.transactionId) &&
        pending.error !== PAYMENT_ORPHAN_UNCERTAIN_MESSAGE
      ) {
        continue;
      }
      found.set(pending.transactionId, {
        transactionId: pending.transactionId,
        tinybars: pending.tinybars,
      });
    }
    for (const bubble of cachedBubblesFor(accountId, peer)) {
      if (!bubble.transactionId) continue;
      if ((bubble.paymentFrom ?? bubble.from) !== accountId) continue;
      if (bubble.paymentStatus === "confirmed" || bubble.paymentStatus === "rejected") continue;
      const uncertainBubble =
        bubble.paymentError === PAYMENT_ORPHAN_UNCERTAIN_MESSAGE ||
        bubble.paymentStatus === "sending" ||
        bubble.paymentStatus === "pending" ||
        bubble.paymentStatus === "confirming" ||
        bubble.paymentStatus === "unverified" ||
        bubble.paymentStatus === "uncertain" ||
        !bubble.paymentStatus;
      if (!uncertainBubble) continue;
      const live = getPendingPayment(accountId, bubble.transactionId);
      if (
        live &&
        (live.status === "pending" || live.status === "confirming") &&
        !paymentMayHaveExpired(bubble.transactionId) &&
        bubble.paymentError !== PAYMENT_ORPHAN_UNCERTAIN_MESSAGE
      ) {
        continue;
      }
      const started = paymentValidStartMs(bubble.transactionId);
      if (started < since) continue;
      found.set(bubble.transactionId, {
        transactionId: bubble.transactionId,
        tinybars: bubble.tinybars ?? "1",
      });
      rememberUncertainPayment(
        accountId,
        {
          peer,
          transactionId: bubble.transactionId,
          tinybars: bubble.tinybars ?? "1",
          createdAt: started,
        },
        since,
      );
    }
    if (found.size === 0) return null;
    const epoch = paymentEpoch;
    const accountCleared = () =>
      paymentEpoch !== epoch ||
      session?.accountId !== accountId ||
      (localStorage.getItem(`gram-pending-payments:${accountId}`) === null &&
        localStorage.getItem(`gram-bubbles:${accountId}`) === null);
    let unresolvedAmount: string | null = null;
    for (const row of found.values()) {
      let receipt: Awaited<ReturnType<MirrorClient["getTransaction"]>> | undefined;
      try {
        receipt = await mirror.getTransaction(row.transactionId);
      } catch {
        if (accountCleared()) throw withPaymentOutcome("Payment NOT sent. The account was signed out.", "unsent");
        unresolvedAmount = row.tinybars;
        continue;
      }
      if (accountCleared()) throw withPaymentOutcome("Payment NOT sent. The account was signed out.", "unsent");
      const verified = verifyPaymentClaim(
        {
          transactionId: row.transactionId,
          tinybars: row.tinybars,
          from: accountId,
          to: peer,
          network: "mainnet",
        },
        receipt ?? null,
      );
      if (verified.status === "confirmed") {
        const bubble = await finalizeConfirmedPayment(
          peer,
          row.transactionId,
          parseTinybarsAmount(row.tinybars),
          verified.receipt.consensusTimestamp,
        );
        return {
          transactionId: row.transactionId,
          tinybars: parseTinybarsAmount(row.tinybars),
          status: "confirmed",
          bubble,
        };
      }
      if (verified.status === "failed") {
        clearUncertainPayment(accountId, row.transactionId);
        continue;
      }
      unresolvedAmount = row.tinybars;
    }
    if (unresolvedAmount && !confirmResend) {
      throw Object.assign(new Error(paymentUncertainConfirmMessage(formatTinybars(parseTinybarsAmount(unresolvedAmount)))), {
        paymentFailure: PAYMENT_RESEND_CONFIRM,
        paymentConfirmToken: paymentConfirmGeneration(accountId, peer),
      });
    }
    return null;
  }

  async function sendHbarInternal(
    peer: string,
    tinybarsInput: bigint,
    options?: { confirmResend?: boolean; confirmToken?: string; replaceTransactionId?: string },
  ): Promise<{ transactionId: string; tinybars: bigint; status?: PaymentUiStatus; bubble?: ChatBubble }> {
    const current = requireSession();
    const to = parsePaymentAccount(peer);
    const tinybars = parseTinybarsAmount(tinybarsInput);
    if (to === current.accountId) {
      throw withPaymentOutcome("Saved Notes cannot send an HBAR payment to the same wallet.", "unsent");
    }
    return withPaymentSendLock(current.accountId, to, async (lock) => {
    const throwIfAborted = () => {
      if (lock.signal.aborted) throw withPaymentOutcome("Payment send timed out.", "unsent");
    };
    throwIfAborted();
    if (options?.replaceTransactionId) {
      const original = getPendingPayment(current.accountId, options.replaceTransactionId);
      if (
        !original ||
        original.replacedBy ||
        (original.status !== "failed" &&
          original.status !== "rejected" &&
          original.status !== "confirming" &&
          original.status !== "pending" &&
          original.status !== "uncertain")
      ) {
        throw withPaymentOutcome("That payment is no longer retryable.", "unsent");
      }
    }
    if (options?.confirmResend) {
      let expected: string;
      try {
        expected = paymentConfirmGeneration(current.accountId, to);
      } catch {
        throw withPaymentOutcome("Payment NOT sent. The payment record could not be saved.", "unsent");
      }
      if ((options.confirmToken ?? "") !== expected) {
        const uncertain = await guardUncertainPayments(current.accountId, to, false);
        if (uncertain) return uncertain;
        throw Object.assign(new Error(paymentUncertainConfirmMessage()), {
          paymentFailure: PAYMENT_RESEND_CONFIRM,
          paymentConfirmToken: expected,
        });
      }
    }
    const uncertain = await guardUncertainPayments(
      current.accountId,
      to,
      Boolean(options?.confirmResend),
    );
    if (uncertain) return uncertain;
    throwIfAborted();
    if (options?.confirmResend && !options.replaceTransactionId) {
      const expired = listPendingPayments(current.accountId).find(
        (row) =>
          row.conversation === to &&
          !row.replacedBy &&
          (row.status === "uncertain" ||
            ((row.status === "pending" || row.status === "confirming") &&
              paymentOrphanMayHaveFailed(row.transactionId))),
      );
      if (expired) options = { ...options, replaceTransactionId: expired.transactionId };
    }
    const open = listOpenPendingPayments(current.accountId).find(
      (row) => row.conversation === to && row.transactionId !== options?.replaceTransactionId,
    );
    if (open) {
      const earlier = open.tinybars;
      if (earlier && parseTinybarsAmount(earlier) !== tinybars) {
        throw withPaymentOutcome(
          `The new amount was not sent. An earlier payment of ${formatTinybars(parseTinybarsAmount(earlier))} HBAR is still confirming.`,
          "unsent",
        );
      }
      await resumePendingPaymentsInternal();
      const transactionId = open.transactionId;
      const existing = getPendingPayment(current.accountId, transactionId);
      return {
        transactionId,
        tinybars: parseTinybarsAmount(existing?.tinybars ?? open.tinybars),
        status: existing?.status === "confirmed" ? "confirmed" : "confirming",
        bubble: paymentBubbleFromPending(
          existing ?? open,
          existing?.status === "confirmed" ? "confirmed" : "confirming",
          PAYMENT_TIMEOUT_MESSAGE,
        ),
      };
    }
    if (paymentSendInFlight) throw withPaymentOutcome("A payment is already in progress.", "unsent");
    paymentSendInFlight = true;
    try {
      const account = await mirror.getAccount(current.accountId);
      throwIfAborted();
      if (!account) throw withPaymentOutcome("Could not read the connected account balance.", "unsent");
      if (tinybars > account.tinybars) {
        throw withPaymentOutcome("That amount is more than the wallet balance.", "unsent");
      }
      if (!options?.confirmResend) {
        let recentError = false;
        let recentAmount = tinybars;
        try {
          if (!mirror.listRecentCryptoTransfers) throw new Error("Mirror transfer history is unavailable.");
          const recent = await mirror.listRecentCryptoTransfers(
            current.accountId,
            to,
            Date.now() - PAYMENT_RECENT_TRANSFER_LOOKBACK_MS,
          );
          const match = recent[0];
          const localRecent = listRecentPayments(
            current.accountId,
            to,
            Date.now() - PAYMENT_RECENT_TRANSFER_LOOKBACK_MS,
          ).filter((row) => row.transactionId !== options?.replaceTransactionId);
          if (match || localRecent[0]) {
            const credited = match?.transfers.find((transfer) => transfer.account === to);
            if (credited && credited.tinybars > 0n) recentAmount = credited.tinybars;
            else if (localRecent[0]) recentAmount = parseTinybarsAmount(localRecent[0].tinybars);
            throw Object.assign(new Error(paymentResendConfirmMessage(formatTinybars(recentAmount))), {
              paymentFailure: PAYMENT_RESEND_CONFIRM,
              paymentConfirmToken: paymentConfirmGeneration(current.accountId, to),
            });
          }
        } catch (cause) {
          if (cause instanceof Error && (cause as { paymentFailure?: string }).paymentFailure === PAYMENT_RESEND_CONFIRM) {
            throw cause;
          }
          recentError = true;
        }
        if (recentError) {
          throw Object.assign(new Error(PAYMENT_RECENT_CHECK_FAILED_MESSAGE), {
            paymentFailure: PAYMENT_RESEND_CONFIRM,
            paymentConfirmToken: paymentConfirmGeneration(current.accountId, to),
          });
        }
      }
      throwIfAborted();
      await openPeerInternal(to, false);
      throwIfAborted();
      if (!threads.get(to)?.mls) {
        throw withPaymentOutcome("Encrypted chat is not ready. The payment was not sent.", "unsent");
      }
      const frozen = await buildFrozenHbarTransfer(current.accountId, to, tinybars);
      throwIfAborted();
      const bubbleId = crypto.randomUUID();
      const pendingRow = {
        transactionId: frozen.transactionId,
        conversation: to,
        tinybars: tinybars.toString(),
        from: current.accountId,
        to,
        network: "mainnet" as const,
        createdAt: new Date().toISOString(),
        bubbleId,
        posted: false,
        confirmed: false,
        status: "pending" as const,
        ...(options?.confirmResend ? { acceptedResend: true } : {}),
      };
      try {
        if (options?.confirmResend) consumePaymentConfirmGeneration(current.accountId, to);
        if (options?.replaceTransactionId) {
          saveReplacementPayment(current.accountId, options.replaceTransactionId, pendingRow);
        } else {
          persistPendingPayment(current.accountId, pendingRow);
        }
      } catch (cause) {
        if (cause instanceof Error && (cause as { paymentOutcome?: string }).paymentOutcome) throw cause;
        if (cause instanceof Error && /no longer retryable/i.test(cause.message)) {
          throw withPaymentOutcome(cause.message, "unsent");
        }
        throw withPaymentOutcome("Payment NOT sent. The payment record could not be saved.", "unsent");
      }
      const pending = getPendingPayment(current.accountId, frozen.transactionId)!;
      rememberRecentPayment(
        current.accountId,
        {
          peer: to,
          transactionId: frozen.transactionId,
          tinybars: tinybars.toString(),
          createdAt: Date.now(),
        },
        Date.now() - PAYMENT_RECENT_TRANSFER_LOOKBACK_MS,
      );
      upsertPaymentBubble(
        current.accountId,
        to,
        paymentBubbleFromPending(pending, "sending"),
      );
      throwIfAborted();
      await announcePaymentInternal(to, frozen.transactionId, tinybars, "pending");
      throwIfAborted();
      const saved = getPendingPayment(current.accountId, frozen.transactionId);
      if (!saved || session?.accountId !== current.accountId) {
        if (accountPaymentStoragePresent(current.accountId) && session?.accountId === current.accountId) {
          upsertPaymentBubble(
            current.accountId,
            to,
            paymentBubbleFromPending(pending, "failed", "Payment NOT sent. No wallet request was made."),
          );
        }
        throw withPaymentOutcome(
          "Payment NOT sent. The payment record was cleared before the wallet request. The posted payment message will resolve from the mirror.",
          "unsent",
        );
      }
      const confirming = updatePendingPayment(current.accountId, frozen.transactionId, { status: "confirming" });
      if (!confirming) {
        if (accountPaymentStoragePresent(current.accountId) && session?.accountId === current.accountId) {
          upsertPaymentBubble(
            current.accountId,
            to,
            paymentBubbleFromPending(pending, "failed", "Payment NOT sent. No wallet request was made."),
          );
        }
        throw withPaymentOutcome(
          "Payment NOT sent. The payment record was cleared before the wallet request. The posted payment message will resolve from the mirror.",
          "unsent",
        );
      }
      lock.releaseDeadline();

      const claim = {
        transactionId: frozen.transactionId,
        tinybars,
        from: current.accountId,
        to,
        network: "mainnet" as const,
      };
      const walletPromise = current.executeTransaction(frozen.bytes, {
        beforeRequest: () => {
          const savedNow = getPendingPayment(current.accountId, frozen.transactionId);
          if (!savedNow || session?.accountId !== current.accountId) {
            throw withPaymentOutcome("Payment NOT sent. No wallet request was made.", "unsent");
          }
        },
      }).then(
        (sent) => {
          clearUnresolvedOverflow(current.accountId, to);
          return { kind: "wallet" as const, sent };
        },
        (cause: unknown) => ({ kind: "wallet-error" as const, cause }),
      );
      const confirmPromise = pollPaymentConfirmation({
        mirror,
        claim,
        timeoutMs: PAYMENT_CONFIRM_TIMEOUT_MS,
      }).then((verified) => ({ kind: "confirm" as const, verified }));

      const winner = await Promise.race([
        walletPromise,
        confirmPromise,
        new Promise<{ kind: "timeout" }>((resolve) =>
          setTimeout(() => resolve({ kind: "timeout" }), PAYMENT_CONFIRM_TIMEOUT_MS),
        ),
      ]);

      if (winner.kind === "confirm" && winner.verified.status === "confirmed") {
        const bubble = await finalizeConfirmedPayment(
          to,
          frozen.transactionId,
          tinybars,
          winner.verified.receipt.consensusTimestamp,
        );
        return { transactionId: frozen.transactionId, tinybars, status: "confirmed", bubble };
      }

      const walletResult = winner.kind === "wallet" || winner.kind === "wallet-error" ? winner : await Promise.race([
        walletPromise,
        new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 50)),
      ]);

      if (walletResult.kind === "wallet-error") {
        const failure = classifyPaymentFailure(walletResult.cause);
        let receipt: Awaited<ReturnType<MirrorClient["getTransaction"]>> = null;
        try {
          receipt = await mirror.getTransaction(frozen.transactionId);
        } catch {
          receipt = null;
        }
        const verified = verifyPaymentClaim(claim, receipt);
        if (verified.status === "confirmed") {
          const bubble = await finalizeConfirmedPayment(
            to,
            frozen.transactionId,
            tinybars,
            verified.receipt.consensusTimestamp,
          );
          return { transactionId: frozen.transactionId, tinybars, status: "confirmed", bubble };
        }
        const walletMessage = walletResult.cause instanceof Error ? walletResult.cause.message : "";
        if (paymentOutcomeOf(walletResult.cause) === "unsent") {
          if (accountPaymentStoragePresent(current.accountId) && session?.accountId === current.accountId) {
            updatePendingPayment(current.accountId, frozen.transactionId, {
              status: "failed",
              error: walletMessage,
            });
            upsertPaymentBubble(
              current.accountId,
              to,
              paymentBubbleFromPending(pending, "failed", walletMessage),
            );
          }
          throw withPaymentOutcome(walletMessage, "unsent", { paymentFailure: "unsent" });
        }
        if (definitiveWalletRejectCode(walletResult.cause) && !(receipt?.result === "SUCCESS")) {
          updatePendingPayment(current.accountId, frozen.transactionId, {
            status: "rejected",
            error: "Payment NOT sent. The wallet rejected the request.",
          });
          upsertPaymentBubble(
            current.accountId,
            to,
            paymentBubbleFromPending(pending, "rejected", "Payment NOT sent. The wallet rejected the request."),
          );
          await announcePaymentInternal(to, frozen.transactionId, tinybars, "failed").catch(() => undefined);
          throw withPaymentOutcome("Payment NOT sent. The wallet rejected the request.", "unsent", {
            paymentFailure: "rejected",
          });
        }
        if (failure.kind === "insufficient" && receipt?.result && receipt.result !== "SUCCESS") {
          updatePendingPayment(current.accountId, frozen.transactionId, {
            status: "failed",
            error: failure.message,
          });
          const bubble = upsertPaymentBubble(
            current.accountId,
            to,
            { ...paymentBubbleFromPending(pending, "failed", failure.message), paymentRetryable: true },
          );
          throw Object.assign(new Error(failure.message), { paymentBubble: bubble, paymentFailure: failure.kind });
        }
        // A lost wallet response, failed ping, or rejection after dispatch is unknown.
        // Keep the frozen tx id and keep confirming. Do not mark failed from one miss.
        if (
          failure.kind === "wallet_not_responding" ||
          failure.kind === "timeout" ||
          failure.kind === "rejected" ||
          failure.kind === "network" ||
          failure.kind === "unknown"
        ) {
          updatePendingPayment(current.accountId, frozen.transactionId, {
            status: "confirming",
            error: PAYMENT_TIMEOUT_MESSAGE,
          });
          upsertPaymentBubble(
            current.accountId,
            to,
            paymentBubbleFromPending(pending, "confirming", PAYMENT_TIMEOUT_MESSAGE),
          );
          void pollPaymentConfirmation({
            mirror,
            claim,
            timeoutMs: PAYMENT_CONFIRM_BACKGROUND_MS,
          }).then(async (later) => {
            if (later.status === "confirmed") {
              await finalizeConfirmedPayment(to, frozen.transactionId, tinybars, later.receipt.consensusTimestamp);
            }
          }).catch(() => undefined);
          if (failure.kind === "rejected") {
            await announcePaymentInternal(to, frozen.transactionId, tinybars, "failed").catch(() => undefined);
          }
          if (failure.kind === "wallet_not_responding") {
            throw withPaymentOutcome(failure.message, "uncertain", { paymentFailure: failure.kind });
          }
        }
      }

      const verified = await pollPaymentConfirmation({
        mirror,
        claim,
        timeoutMs: winner.kind === "timeout" || walletResult.kind === "wallet-error" ? 2_000 : PAYMENT_CONFIRM_TIMEOUT_MS,
      });
      if (verified.status === "confirmed") {
        const bubble = await finalizeConfirmedPayment(
          to,
          frozen.transactionId,
          tinybars,
          verified.receipt.consensusTimestamp,
        );
        return { transactionId: frozen.transactionId, tinybars, status: "confirmed", bubble };
      }
      if (verified.status === "failed") {
        updatePendingPayment(current.accountId, frozen.transactionId, {
          status: "failed",
          error: verified.reason,
        });
        upsertPaymentBubble(
          current.accountId,
          to,
          { ...paymentBubbleFromPending(pending, "failed", verified.reason), paymentRetryable: true },
        );
        throw new Error(verified.reason);
      }
      if (verified.status === "unverified") {
        upsertPaymentBubble(
          current.accountId,
          to,
          paymentBubbleFromPending(pending, "unverified", verified.reason),
        );
        throw new Error(verified.reason);
      }

      updatePendingPayment(current.accountId, frozen.transactionId, { status: "confirming" });
      const bubble = upsertPaymentBubble(
        current.accountId,
        to,
        paymentBubbleFromPending(pending, "confirming", PAYMENT_TIMEOUT_MESSAGE),
      );
      void pollPaymentConfirmation({
        mirror,
        claim,
        timeoutMs: PAYMENT_CONFIRM_BACKGROUND_MS,
      }).then(async (later) => {
        if (later.status === "confirmed") {
          await finalizeConfirmedPayment(to, frozen.transactionId, tinybars, later.receipt.consensusTimestamp);
        }
      }).catch(() => undefined);
      return { transactionId: frozen.transactionId, tinybars, status: "confirming", bubble };
    } finally {
      paymentSendInFlight = false;
    }
    });
  }

  const service: ChatService = {
    deviceLinkPending() {
      return deviceBindRequired;
    },

    async ensureReady(next, readyOptions) {
      let settleReady: () => void = () => {};
      readyPromise = new Promise<void>((resolve) => {
        settleReady = resolve;
      });
      markStartupStart("ensure-ready");
      try {
        await ensureReadyInternal(next, readyOptions);
      } finally {
        markStartupEnd("ensure-ready", next.accountId);
        settleReady();
      }
    },

    resetDevice(next, options) {
      listenForDeviceChanges();
      return resetUnreadableDevice(next, options);
    },

    async deviceResetChoices(next) {
      if (!apiUrl || !session || session.accountId !== next.accountId) return [];
      if (getUnverifiedDeviceRevocation(next.accountId)) return [];
      const epoch = lifecycle;
      let readable: StoredDevice | null = null;
      try {
        readable = await loadDevice(keyStoreFor(next.accountId + ":device"), next.accountId);
      } catch {
        // Use local identification metadata for the unreadable device.
      }
      if (isStale(epoch, next.accountId)) return [];
      const previous = await findResetPreviousDevice(next.accountId, readable);
      if (isStale(epoch, next.accountId) || !previous.ambiguous) return [];
      const candidate = await lookupReplaceCandidate(next.accountId);
      if (isStale(epoch, next.accountId)) return [];
      const api = apiSession;
      const listed =
        api?.tokens?.access
          ? await api.client.devicesList().catch(() => [])
          : [];
      if (isStale(epoch, next.accountId)) return [];
      return previous.active.map((row) => {
        const details = listed.find((item) => item.deviceId === row.deviceId);
        const binding = parseBindingText(row.binding.text);
        return {
          deviceId: row.deviceId,
          label: details?.label ?? row.deviceLabel ?? null,
          linkedAt: details?.linkedAt ?? binding?.issuedAt ?? null,
          sameInstallation: candidate?.deviceId === row.deviceId,
          inboxTopic: binding?.inboxTopic ?? null,
        };
      });
    },

    async openSelf() {
      return openSelfInternal(false);
    },

    async lookupWallet(raw) {
      const parsed = parseAccountId(raw);
      if (!parsed.ok) {
        return {
          accountId: raw.trim(),
          found: false,
          tinybars: null,
          hbar: null,
          keyType: null,
          gramDeviceActive: false,
          inboxTopic: null,
          status: parsed.message,
        };
      }
      const account = await mirror.getAccount(parsed.accountId);
      if (!account) {
        return {
          accountId: parsed.accountId,
          found: false,
          tinybars: null,
          hbar: null,
          keyType: null,
          gramDeviceActive: false,
          inboxTopic: null,
          status: `Account ${parsed.accountId} was not found on Hedera mainnet.`,
        };
      }
      let gramDeviceActive = false;
      let inbox: string | null = null;
      if (apiSession) {
        try {
          watchedAccounts.add(parsed.accountId);
          await ingestDirectory(
            parsed.accountId,
            await apiSession.client.directoryGet(parsed.accountId),
          );
          const binding = latestBinding(
            bindings.filter((item) => !revoked.has(`${item.account}/${item.deviceId}`)),
            parsed.accountId,
          );
          gramDeviceActive = Boolean(binding);
          inbox = binding?.inboxTopic ?? null;
        } catch {
          gramDeviceActive = false;
        }
      } else {
        await syncDirectory();
        const binding = latestBinding(
          bindings.filter((item) => !revoked.has(`${item.account}/${item.deviceId}`)),
          parsed.accountId,
        );
        gramDeviceActive = Boolean(binding);
        inbox = binding?.inboxTopic ?? null;
      }
      return {
        accountId: parsed.accountId,
        found: true,
        tinybars: account.tinybars,
        hbar: account.hbar,
        keyType: account.keyType,
        gramDeviceActive,
        inboxTopic: inbox,
        status: gramDeviceActive
          ? `${parsed.accountId} has an active Gram device.`
          : `${parsed.accountId} is on Hedera mainnet and has no active Gram device yet.`,
      };
    },

    async openPeer(peer) {
      const result = await openPeerInternal(peer, false);
      if (session && result.topicId) {
        markPeerNotOnGram(session.accountId, peer, false);
      }
      return result;
    },

    hasActiveDm(peer) {
      return Boolean(threads.get(peer)?.mls);
    },

    /** True when this account already has a DM thread with `peer` (MLS state may still be loading). */
    hasKnownDm(peer) {
      return threads.has(peer);
    },

    async ensureDmMls(peer) {
      await restoreMlsIfMissing(peer);
      if (!threads.get(peer)?.mls && apiSession) {
        await pollInboxInternal(false, { skipPendingDms: true }).catch(() => []);
      }
      return Boolean(threads.get(peer)?.mls);
    },

    hasUndecryptableMessages(threadKey) {
      const current = session;
      if (!current) return false;
      return hasUndecryptableFor(current.accountId, threadKey);
    },

    isThreadReady(peer) {
      if (!session || !engine) return false;
      if (peer === session.accountId) {
        // Self notes are stored locally; sendText creates MLS if needed. No relay token required.
        return Boolean(engine);
      }
      if (deviceBindRequired) return false;
      return Boolean(threads.get(peer)?.mls);
    },

    whenReady() {
      return readyPromise ?? Promise.resolve();
    },

    async syncPendingDms() {
      const current = session;
      if (!current) return;
      await syncPendingDmsInternal(lifecycle, current.accountId, apiSession, true);
    },

    async sendPendingDm(peer, text) {
      const current = requireSession();
      const parsed = parseAccountId(peer);
      if (!parsed.ok) throw new Error(parsed.message);
      if (parsed.accountId === current.accountId) {
        throw new Error("Cannot queue a pending DM to yourself.");
      }
      const epoch = lifecycle;
      // Throws PendingDmQueueLockedError if the stored queue cannot be decrypted;
      // the ciphertext is never overwritten in that case.
      const queued = await enqueuePendingDmMessage(current.accountId, parsed.accountId, text);
      let serverRow = null;
      let upsertFailed = false;
      if (apiSession?.tokens?.access) {
        try {
          const res = await apiSession.client.pendingDmsUpsert({
            recipient: parsed.accountId,
            count: 1,
          });
          serverRow = res.pending;
        } catch {
          // Local encrypted queue is persisted; sync retries the upsert.
          upsertFailed = true;
        }
      }
      setPendingUpsertFailure(current.accountId, parsed.accountId, upsertFailed);
      if (!isStale(epoch, current.accountId)) {
        recordOutgoingPendingMessage(current.accountId, parsed.accountId, queued, serverRow);
        if (serverRow?.recipientReady) {
          void flushPendingDmForPeer(epoch, current.accountId, parsed.accountId, serverRow.id);
        }
      }
      return pendingMessageToBubble(current.accountId, queued, { queueFailed: upsertFailed });
    },

    /** Retry the server metadata upsert for a peer whose earlier upsert failed. */
    async retryPendingDmQueue(peer) {
      const current = requireSession();
      const parsed = parseAccountId(peer);
      if (!parsed.ok) throw new Error(parsed.message);
      const epoch = lifecycle;
      const queue = await loadPendingDmQueue(current.accountId);
      const list = queue[parsed.accountId] ?? [];
      if (list.length === 0) return;
      if (!apiSession?.tokens?.access) return;
      try {
        const res = await apiSession.client.pendingDmsUpsert({
          recipient: parsed.accountId,
          count: Math.min(50, Math.max(1, list.length)),
        });
        setPendingUpsertFailure(current.accountId, parsed.accountId, false);
        if (isStale(epoch, current.accountId)) return;
        recordOutgoingPendingMessage(current.accountId, parsed.accountId, list[list.length - 1]!, res.pending);
        if (res.pending.recipientReady) {
          void flushPendingDmForPeer(epoch, current.accountId, parsed.accountId, res.pending.id);
        }
      } catch {
        setPendingUpsertFailure(current.accountId, parsed.accountId, true);
      }
      notifyRealtime();
    },

    /** Recipient dismisses the waiting row from sender (hides it for this recipient only). */
    async dismissIncomingPendingDm(sender) {
      const current = requireSession();
      const parsed = parseAccountId(sender);
      if (!parsed.ok) throw new Error(parsed.message);
      if (!apiSession?.tokens?.access) return;
      const epoch = lifecycle;
      try {
        await apiSession.client.pendingDmsDismissIncoming(parsed.accountId);
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
      }
      if (isStale(epoch, current.accountId)) return;
      removeIncomingPending(current.accountId, parsed.accountId);
      notifyRealtime();
    },

    async loadThread(peer, loadOptions) {
      const interactive = loadOptions?.interactiveDeviceLink !== false;
      priorityRestoreKey = peer;
      let thread = threads.get(peer);
      const current = session;
      if (engine && (!thread || !thread.mls)) {
        // Lazy per-thread MLS restore for a placeholder left by the server sync,
        // or for a saved thread the background restore has not reached yet.
        await restoreMlsIfMissing(peer);
        thread = threads.get(peer);
      }
      if (!engine && current) {
        // Engine not created yet (cold start): show cached history instead of throwing.
        return cachedHistoryFor(current.accountId, peer);
      }
      if (!thread) {
        if (current && peer !== current.accountId && !peer.startsWith("group:")) {
          let queueMap: PendingDmQueueMap;
          try {
            queueMap = await loadPendingDmQueue(current.accountId);
            setPendingQueueLocked(current.accountId, false);
          } catch {
            setPendingQueueLocked(current.accountId, true);
            return [];
          }
          const pendingList = queueMap[peer] ?? [];
          if (pendingList.length > 0) {
            return pendingList.map((item) => pendingBubble(current.accountId, peer, item));
          }
        }
        return [];
      }
      const mls = requireEngine();
      if (!current) throw new Error("Connect a wallet first.");
      if (peer === current.accountId) {
        markStartupStart("history-fetch");
        const notes = dropClearedBubbles(current.accountId, current.accountId, readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, []));
        if (notes.length === 0 && (threadActivity.get(peer)?.messageCount ?? 0) > 0) {
          markThreadUndecryptable(current.accountId, peer);
        }
        markStartupEnd("history-fetch", peer);
        return notes;
      }
      const loadEpoch = lifecycle;
      const loadStale = () => isStale(loadEpoch, current.accountId);
      const hasParkedRevocations =
        isRemoteTopicId(thread.topicId) &&
        loadParkedRevocations(current.accountId, thread.topicId).length > 0;
      await syncDirectory(hasParkedRevocations);
      if (loadStale()) return cachedHistoryFor(current.accountId, peer);
      const parkedRecoveryBubbles = await retryParkedRevocationCommits(
        current.accountId,
        peer,
        thread,
        mls,
        loadStale,
      );
      if (loadStale()) return cachedHistoryFor(current.accountId, peer);
      markStartupStart("history-fetch");
      const messages: LedgerMessage[] = [];
      try {
        let pageCursor = thread.cursor;
        for (let page = 0; page < 10; page += 1) {
          const batch = await readTopic(thread.topicId, pageCursor, interactive);
          if (batch.length === 0) break;
          messages.push(...batch);
          let maxSeq = pageCursor;
          for (const m of batch) {
            maxSeq = Math.max(maxSeq, m.lastSeq);
            topicHeadSeq.set(thread.topicId, Math.max(topicHeadSeq.get(thread.topicId) ?? 0, m.lastSeq));
          }
          if (batch.length < 100 || maxSeq <= pageCursor) break;
          pageCursor = maxSeq;
        }
      } finally {
        markStartupEnd("history-fetch", peer);
      }
      let working: ChatBubble[] = cachedBubblesFor(current.accountId, peer).filter(
        (bubble) => !isGroupPhotoBody(bubble.text),
      );
      const newBubbles: ChatBubble[] = [];
      let controlsMutated = false;

      const persistControlMutation = (updated: ChatBubble) => {
        if (updated.deleted) {
          persistMessageUx(current.accountId, peer, updated, {
            deleted: true,
            deletedAt: updated.deletedAt,
            deletedBy: updated.deletedBy,
            deletedScope: updated.deletedScope ?? "everyone",
          });
        } else if (updated.editRev) {
          persistMessageUx(current.accountId, peer, updated, {
            text: updated.text,
            editedAt: updated.editedAt,
            editRev: updated.editRev,
            editHistory: updated.editHistory,
            reactions: updated.reactions,
          });
        }
      };

      for (const notice of parkedRecoveryBubbles) {
        if (!working.some((b) => b.id && b.id === notice.id)) {
          newBubbles.push(notice);
          working = [...working, notice];
        }
      }
      await ensurePendingCommitRestored(current.accountId, thread);
      if (loadStale()) return working;
      let loadBackfillAttempted = false;
      const loadQueue = [...messages];
      for (let qi = 0; qi < loadQueue.length; qi += 1) {
        const message = loadQueue[qi]!;
        if (!thread.mls) {
          const env = decodeEnvelope(message.payload);
          if (env?.kind === EnvelopeKind.MLS_APP) {
            markThreadUndecryptable(current.accountId, peer);
          }
          continue;
        }
        if (message.lastSeq <= thread.cursor) continue;
        if (isSequenceGap(thread.cursor, message) && isNoopEnvelope(message.payload)) {
          if (!loadBackfillAttempted && isRemoteTopicId(thread.topicId)) {
            loadBackfillAttempted = true;
            const backfill = await readTopicPaginated(
              thread.topicId,
              thread.cursor,
              interactive,
              message.firstSeq - 1,
            );
            if (loadStale()) return working;
            const missing = backfill.filter(
              (m) => m.lastSeq > thread.cursor && m.lastSeq < message.firstSeq,
            );
            if (missing.length > 0) {
              loadQueue.splice(qi, 0, ...missing);
              qi -= 1;
              continue;
            }
          }
          handleSequenceGap(current.accountId, peer, thread.cursor, thread.mls, message);
          break;
        }
        if (await resolvePendingCommitAtMessage(current.accountId, peer, thread, message, false, loadStale)) {
          clearThreadOutOfSync(current.accountId, peer);
          continue;
        }
        try {
          const outcome = await decryptWithRevocationRefresh(current.accountId, mls, peer, thread, message, loadStale);
          if (loadStale()) return working;
          if (outcome.status === "defer") break;
          if (outcome.status === "reject" || outcome.status === "parked") {
            thread.cursor = Math.max(thread.cursor, message.lastSeq);
            continue;
          }
          const { decoded } = outcome;
          thread.mls = decoded.state;
          thread.cursor = Math.max(thread.cursor, message.lastSeq);
          clearThreadOutOfSync(current.accountId, peer);
          if (
            thread.pendingCommit &&
            thread.mls.groupContext.epoch > thread.pendingCommit.baseEpoch
          ) {
            thread.pendingCommit = null;
          }
          if (decoded.membershipChange) {
            const notices = membershipChangeBubbles(
              thread.topicId,
              message,
              decoded.sender,
              decoded.membershipChange,
            );
            for (const notice of notices) {
              newBubbles.push(notice);
              working = [...working, notice];
            }
          }
          if (!decoded.plaintext || !decoded.sender) continue;
          const app = decodeAppMessage(decoded.plaintext);
          if (!app) continue;
          if (app.t === "edit" && "targetId" in app) {
            const applied = applyEditToBubbles(
              working,
              app,
              decoded.sender,
              message.consensusTimestamp,
            );
            if (applied.status === "applied" && applied.updated) {
              working = applied.bubbles;
              controlsMutated = true;
              persistControlMutation(applied.updated);
            } else if (applied.status === "not-found") {
              bufferPendingControl(current.accountId, peer, {
                kind: "edit",
                sender: decoded.sender,
                targetId: app.targetId,
                rev: app.rev,
                body: app.body,
                at: app.editedAt,
                consensusTimestamp: message.consensusTimestamp,
              });
            }
            continue;
          }
          if (app.t === "delete" && "targetId" in app) {
            const applied = applyDeleteToBubbles(working, app, decoded.sender);
            if (applied.status === "applied" && applied.updated) {
              working = applied.bubbles;
              controlsMutated = true;
              persistControlMutation(applied.updated);
            } else if (applied.status === "not-found") {
              bufferPendingControl(current.accountId, peer, {
                kind: "delete",
                sender: decoded.sender,
                targetId: app.targetId,
                at: app.deletedAt,
                consensusTimestamp: message.consensusTimestamp,
              });
            }
            continue;
          }
          if (app.t === "hbar" && "transactionId" in app) {
            const dmPeer = peer.startsWith("group:") ? null : peer;
            if (!dmPeer) continue;
            const own = current.accountId;
            let tinybars: bigint;
            let txId: string;
            try {
              tinybars = parseTinybarsAmount(app.tinybars);
              txId = parsePaymentTransactionId(app.transactionId).sdkId;
            } catch {
              continue;
            }
            const claimedFrom = app.from ? parseAccountId(app.from) : null;
            const claimedTo = app.to ? parseAccountId(app.to) : null;
            const receipt = await mirror.getTransaction(txId).catch(() => null);
            if (receipt?.consensusTimestamp && receiptPredatesThread(receipt.consensusTimestamp, thread.startedAt)) {
              continue;
            }
            const expectedTo = decoded.sender === own ? dmPeer : own;
            const claimTampered =
              (claimedFrom?.ok && claimedFrom.accountId !== decoded.sender) ||
              (claimedTo?.ok && claimedTo.accountId !== expectedTo) ||
              (app.network !== undefined && app.network !== "mainnet");
            const verified = claimTampered
              ? ({ status: "unverified", reason: "Payment claim fields do not match this conversation." } as const)
              : verifyPaymentClaim(
                  {
                    transactionId: txId,
                    tinybars,
                    from: decoded.sender,
                    to: expectedTo,
                    network: "mainnet",
                    status: app.status,
                  },
                  receipt,
                );
            const existing = working.find(
              (bubble) => bubble.transactionId && paymentTransactionIdsEqual(bubble.transactionId, txId),
            );
            if (existing && verified.status !== "confirmed") {
              if (
                app.status === "failed" &&
                decoded.sender === (existing.paymentFrom ?? existing.from) &&
                !claimTampered
              ) {
                existing.paymentAdvisory = "Sender cancelled";
                working = working.map((bubble) => (bubble === existing ? { ...existing } : bubble));
                controlsMutated = true;
              }
              continue;
            }
            const payId =
              existing?.id ??
              acceptPayloadMessageId(working, app.id, decoded.sender, message.consensusTimestamp);
            let paymentStatus: PaymentUiStatus = "pending";
            if (verified.status === "confirmed") paymentStatus = "confirmed";
            else if (verified.status === "unverified") paymentStatus = "unverified";
            else if (verified.status === "failed") paymentStatus = "failed";
            if (verified.status === "confirmed") {
              const redemptionKey =
                receipt?.consensusTimestamp != null
                  ? paymentRedemptionKey(receipt.transactionId || txId, receipt.consensusTimestamp)
                  : parsePaymentTransactionId(txId).mirrorId;
              const priorThread = confirmedPaymentConversation(own, txId);
              const otherThread = Boolean(priorThread && dmPeer && priorThread !== dmPeer);
              if (otherThread || (redeemedPayments(own).has(redemptionKey) && !sameThreadKeepsConfirmed(priorThread, dmPeer ?? ""))) {
                paymentStatus = "unverified";
              } else {
                rememberPayment(own, redemptionKey);
                noteOutgoingPaymentConfirmed(own, dmPeer ?? "", txId, decoded.sender);
              }
            }
            const payBubble: ChatBubble = {
              sequence: message.lastSeq,
              ...(payId ? { id: payId } : {}),
              from: decoded.sender,
              amount: formatTinybars(tinybars),
              tinybars: tinybars.toString(),
              transactionId: txId,
              paymentFrom: decoded.sender,
              paymentTo: decoded.sender === own ? dmPeer : own,
              paymentNetwork: "mainnet",
              paymentStatus,
              hashscanUrl: hashscanTransactionUrl(txId),
              consensusTimestamp: message.consensusTimestamp,
              ...(verified.status === "unverified" || verified.status === "failed"
                ? { paymentError: verified.reason }
                : {}),
            };
            if (existing) {
              working = working.map((bubble) => (bubble === existing ? { ...existing, ...payBubble } : bubble));
            } else {
              newBubbles.push(payBubble);
              working = [...working, payBubble];
            }
            continue;
          }
          if (app.t === "attach" && "blob" in app) {
            const attachId = acceptPayloadMessageId(
              working,
              app.id,
              decoded.sender,
              message.consensusTimestamp,
            );
            const attachBubble: ChatBubble = {
              sequence: message.lastSeq,
              ...(attachId ? { id: attachId } : {}),
              from: decoded.sender,
              attachment: app,
              consensusTimestamp: message.consensusTimestamp,
            };
            newBubbles.push(attachBubble);
            working = [...working, attachBubble];
            continue;
          }
          if ("body" in app && isGroupPhotoBody(app.body)) {
            const notice = applyGroupPhotoPart(
              current.accountId,
              peer,
              decoded.sender,
              app.body,
              message.consensusTimestamp,
            );
            if (notice) {
              newBubbles.push(notice);
              working = [...working, notice];
            }
            continue;
          }
          if ("body" in app) {
            const appId = acceptPayloadMessageId(
              working,
              "id" in app ? app.id : undefined,
              decoded.sender,
              message.consensusTimestamp,
            );
            const textBubble: ChatBubble = {
              ...(appId ? { id: appId } : {}),
              ...(() => {
                const clamped =
                  "sentAt" in app ? clampPendingSentAt(app.sentAt, message.consensusTimestamp) : undefined;
                return clamped ? { sentAt: clamped } : {};
              })(),
              from: decoded.sender,
              text: app.body,
              consensusTimestamp: message.consensusTimestamp,
              sequence: message.lastSeq,
              topicId: thread.topicId,
            };
            newBubbles.push(textBubble);
            working = [...working, textBubble];
          }
        } catch {
          // R4-F2: Never skip past a real future-epoch sequence gap. Attempt backfill once, then stall
          // before the gap so the missing commit can be applied when it arrives without forking.
          if (isFutureEpochSequenceGap(thread.cursor, thread.mls, message)) {
            if (!loadBackfillAttempted && isRemoteTopicId(thread.topicId)) {
              loadBackfillAttempted = true;
              const backfill = await readTopicPaginated(
                thread.topicId,
                thread.cursor,
                interactive,
                message.firstSeq - 1,
              );
              if (loadStale()) return working;
              const missing = backfill.filter(
                (m) => m.lastSeq > thread.cursor && m.lastSeq < message.firstSeq,
              );
              if (missing.length > 0) {
                loadQueue.splice(qi, 0, ...missing);
                qi -= 1;
                continue;
              }
            }
            handleSequenceGap(current.accountId, peer, thread.cursor, thread.mls, message);
            break;
          }
          const env = decodeEnvelope(message.payload);
          if (env?.kind === EnvelopeKind.MLS_APP) {
            // Record undecryptable application messages (e.g. from before this device was linked)
            // so the UI shows a clear placeholder instead of a blank thread.
            markThreadUndecryptable(current.accountId, peer);
          }
          thread.cursor = Math.max(thread.cursor, message.lastSeq);
        }
      }
      for (const bubble of working) {
        if (bubble.transactionId && bubble.paymentStatus === "confirmed") {
          noteOutgoingPaymentConfirmed(
            current.accountId,
            peer,
            bubble.transactionId,
            bubble.paymentFrom ?? bubble.from,
          );
          clearUncertainPayment(current.accountId, bubble.transactionId);
        }
      }
      const lookupOrder = working
        .map((bubble, index) => ({ bubble, index }))
        .filter(
          ({ bubble }) =>
            bubble.transactionId &&
            bubble.amount &&
            !bubble.deleted &&
            bubble.paymentStatus !== "confirmed" &&
            bubble.paymentStatus !== "failed" &&
            bubble.paymentStatus !== "rejected",
        )
        .sort((left, right) => paymentBubbleTime(right.bubble) - paymentBubbleTime(left.bubble));
      const lookupStart = paymentLookupCursor.get(`${current.accountId}:${peer}`) ?? 0;
      const rotated = lookupOrder.length <= 8
        ? lookupOrder
        : Array.from({ length: 8 }, (_, offset) => lookupOrder[(lookupStart + offset) % lookupOrder.length]!);
      if (lookupOrder.length > 8) {
        paymentLookupCursor.set(`${current.accountId}:${peer}`, (lookupStart + 8) % lookupOrder.length);
      }
      const selected = rotated.map(({ bubble }) => bubble);
      for (const bubble of selected) {
        if (bubble.transactionId && bubble.paymentStatus === "confirmed") {
          clearUncertainPayment(current.accountId, bubble.transactionId);
        }
        if (!bubble.transactionId || bubble.paymentStatus === "confirmed" || bubble.deleted) continue;
        if (!bubble.amount) continue;
        try {
          parsePaymentTransactionId(bubble.transactionId);
        } catch {
          bubble.paymentStatus = "unverified";
          bubble.paymentError = "Cached payment transaction ID is invalid.";
          controlsMutated = true;
          continue;
        }
        let receipt: Awaited<ReturnType<MirrorClient["getTransaction"]>> = null;
        let lookupFailed = false;
        try {
          receipt = await mirror.getTransaction(bubble.transactionId);
        } catch {
          lookupFailed = true;
        }
        const verified = verifyPaymentClaim(
          {
            transactionId: bubble.transactionId,
            tinybars: bubble.tinybars ?? "1",
            from: bubble.paymentFrom ?? bubble.from,
            to: bubble.paymentTo ?? (bubble.from === current.accountId ? peer : current.accountId),
            network: bubble.paymentNetwork ?? "mainnet",
          },
          receipt,
        );
        if (verified.status === "confirmed") {
          const priorThread = confirmedPaymentConversation(current.accountId, bubble.transactionId);
          if (priorThread && priorThread !== peer) {
            bubble.paymentStatus = "unverified";
            bubble.paymentError = "This transaction ID was already confirmed in another thread.";
          } else {
            noteOutgoingPaymentConfirmed(
              current.accountId,
              peer,
              bubble.transactionId,
              bubble.paymentFrom ?? bubble.from,
            );
            bubble.paymentStatus = "confirmed";
            clearUncertainPayment(current.accountId, bubble.transactionId);
            clearUnresolvedOverflow(current.accountId, peer, bubble.transactionId);
            if (
              listPendingPayments(current.accountId).some(
                (row) => row.transactionId === bubble.transactionId && row.acceptedResend,
              )
            ) {
              clearUnresolvedOverflow(current.accountId, peer);
            }
            delete bubble.paymentError;
            delete bubble.paymentAdvisory;
          }
          controlsMutated = true;
        } else if (verified.status === "unverified" || verified.status === "failed") {
          bubble.paymentStatus = verified.status;
          bubble.paymentError = verified.reason;
          controlsMutated = true;
        } else if (bubble.transactionId) {
          const senderOrphan =
            (bubble.paymentFrom ?? bubble.from) === current.accountId &&
            !getPendingPayment(current.accountId, bubble.transactionId) &&
            (bubble.paymentStatus === "sending" ||
              bubble.paymentStatus === "pending" ||
              bubble.paymentStatus === "confirming" ||
              !bubble.paymentStatus);
          const incoming = bubble.paymentFrom !== current.accountId;
          const orphanReady = senderOrphan && paymentOrphanMayHaveFailed(bubble.transactionId);
          const incomingReady = incoming && paymentMayHaveExpired(bubble.transactionId);
          if ((orphanReady || incomingReady) && !lookupFailed && receipt === null) {
            bubble.paymentStatus = "failed";
            bubble.sending = false;
            bubble.paymentRetryable = false;
            bubble.paymentError = senderOrphan
              ? PAYMENT_ORPHAN_UNCERTAIN_MESSAGE
              : "This payment expired before the mirror node recorded it.";
            if (senderOrphan && bubble.transactionId) {
              rememberUncertainPayment(
                current.accountId,
                {
                  peer,
                  transactionId: bubble.transactionId,
                  tinybars: bubble.tinybars ?? "1",
                  createdAt: Date.now(),
                },
                Date.now() - PAYMENT_UNCERTAIN_RETENTION_MS,
              );
            }
            controlsMutated = true;
          }
        }
      }
      const failedCutoff = Date.now() - 24 * 60 * 60 * 1000;
      const failedCandidates = working
        .filter(
          (bubble) =>
            bubble.paymentStatus === "failed" &&
            bubble.transactionId &&
            bubble.amount &&
            !bubble.deleted &&
            (/expired before the mirror/i.test(bubble.paymentError ?? "") ||
              bubble.paymentError === PAYMENT_ORPHAN_UNCERTAIN_MESSAGE) &&
            paymentBubbleTime(bubble) >= failedCutoff,
        )
        .sort((left, right) => paymentBubbleTime(right) - paymentBubbleTime(left));
      const failedKey = `${current.accountId}:${peer}:failed`;
      const failedStart = paymentLookupCursor.get(failedKey) ?? 0;
      const failedBatch =
        failedCandidates.length <= 4
          ? failedCandidates
          : Array.from({ length: 4 }, (_, offset) => failedCandidates[(failedStart + offset) % failedCandidates.length]!);
      if (failedCandidates.length > 4) {
        paymentLookupCursor.set(failedKey, (failedStart + 4) % failedCandidates.length);
      }
      for (const bubble of failedBatch) {
        if (!bubble.transactionId) continue;
        try {
          const receipt = await mirror.getTransaction(bubble.transactionId);
          if (!receipt) continue;
          const verified = verifyPaymentClaim(
            {
              transactionId: bubble.transactionId,
              tinybars: bubble.tinybars ?? "1",
              from: bubble.paymentFrom ?? bubble.from,
              to: bubble.paymentTo ?? (bubble.from === current.accountId ? peer : current.accountId),
              network: bubble.paymentNetwork ?? "mainnet",
            },
            receipt,
          );
          if (verified.status === "confirmed") {
            const priorThread = confirmedPaymentConversation(current.accountId, bubble.transactionId);
            if (priorThread && priorThread !== peer) {
              bubble.paymentStatus = "unverified";
              bubble.paymentError = "This transaction ID was already confirmed in another thread.";
            } else {
              noteOutgoingPaymentConfirmed(
                current.accountId,
                peer,
                bubble.transactionId,
                bubble.paymentFrom ?? bubble.from,
              );
              bubble.paymentStatus = "confirmed";
              clearUncertainPayment(current.accountId, bubble.transactionId);
              clearUnresolvedOverflow(current.accountId, peer, bubble.transactionId);
              if (
                listPendingPayments(current.accountId).some(
                  (row) => row.transactionId === bubble.transactionId && row.acceptedResend,
                )
              ) {
                clearUnresolvedOverflow(current.accountId, peer);
              }
              delete bubble.paymentError;
              delete bubble.paymentAdvisory;
            }
            controlsMutated = true;
          }
        } catch {
          // A mirror error leaves the expired bubble failed.
        }
      }
      await persistThread(peer, thread);
      if (session?.accountId !== current.accountId) return working;
      const convId = topicConversationIds.get(thread.topicId);
      if (convId && apiSession) {
        void this.loadReceipts?.(convId);
        const head = topicHeadSeq.get(thread.topicId);
        const ackSeq = head === undefined ? thread.cursor : Math.min(thread.cursor, head);
        if (ackSeq > 0) {
          void this.ackReceipts?.(convId, { deliveredSeq: ackSeq, seenSeq: ackSeq });
        }
      }
      const drained = drainPendingControls(current.accountId, peer, working);
      if (drained.mutated.length > 0) {
        working = drained.bubbles;
        controlsMutated = true;
        for (const updated of drained.mutated) {
          persistControlMutation(updated);
        }
      }
      // Messages already read before a reload are behind the saved cursor and cannot be
      // decrypted again (MLS state ratcheted forward), so keep a local history cache.
      if (controlsMutated) {
        writeCachedBubblesForThread(current.accountId, peer, working);
      } else if (newBubbles.length > 0) {
        rememberBubbles(current.accountId, peer, newBubbles);
      }
      return working;
    },

    async sendText(peer, text, id) {
      const current = requireSession();
      if (peer === current.accountId) {
        const existing = threads.get(peer);
        if (!existing?.mls || !isRemoteTopicId(existing.topicId)) {
          if (!engine) await this.ensureReady(current, { explicitDeviceLink: true });
          await openSelfInternal(true);
        }
      }
      let thread = threads.get(peer);
      if (thread && !thread.mls) {
        await restoreMlsIfMissing(peer);
        thread = threads.get(peer);
      }
      if (thread && !thread.mls && apiSession) {
        await pollInboxInternal(true, { skipPendingDms: true }).catch(() => []);
        thread = threads.get(peer);
      }
      if (thread && !thread.mls && peer !== current.accountId) {
        await openPeerInternal(peer, true);
        thread = threads.get(peer);
      }
      if (!thread?.mls) throw new Error("Open the thread after both wallets are ready.");
      await syncDirectory();
      assertLocalDeviceActive();
      await syncThreadDevices(peer, true);
      const mls = requireEngine();
      const previous = thread.mls;
      const msgId = id ?? crypto.randomUUID();
      const encrypted = await mls.encryptBytes(thread.mls, encodeTextMessage(text, msgId));
      thread.mls = encrypted.state;
      try {
        if (peer === current.accountId) {
          const notes = localSelfNotes(current.accountId);
          const lastSeq = (notes.at(-1)?.lastSeq ?? 0) + 1;
          const consensusTimestamp = nowConsensusTimestamp();
          notes.push({
            payload: encodeBase64Url(encrypted.envelope),
            consensusTimestamp,
            lastSeq,
          });
          writeLocalSelfNotes(current.accountId, notes);
          const sentBubble: ChatBubble = { id: msgId, from: current.accountId, text, consensusTimestamp };
          const bubbles = readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, []);
          bubbles.push(sentBubble);
          writeAccountJson(SELF_BUBBLE_KEY, current.accountId, bubbles);
          if (apiSession && isRemoteTopicId(thread.topicId)) {
            try {
              await submitEnvelope(thread.topicId, encrypted.envelope, true);
            } catch (cause) {
              const status = cause instanceof ApiError ? cause.status : 0;
              if (status === 404 || status === 403) {
                const recovered = await createSelfConversationTopic(current.accountId, true);
                if (recovered && recovered !== thread.topicId) {
                  const nextThread = { ...thread, topicId: recovered, cursor: 0 };
                  await persistSelfThread(current.accountId, nextThread);
                  await resendLocalSelfNotes(current.accountId, recovered, true);
                }
              }
              // Keep the locally persisted encrypted note even when relay submit fails.
            }
          }
        } else {
          const posted = await submitEnvelope(thread.topicId, encrypted.envelope, true);
          const sentBubble: ChatBubble = {
            id: msgId,
            from: current.accountId,
            text,
            consensusTimestamp: posted.consensusTimestamp,
            sequence: posted.lastSeq,
            topicId: thread.topicId,
            delivered: posted.delivered ?? true,
          };
          if (session?.accountId === current.accountId) {
            rememberBubbles(current.accountId, peer, [sentBubble]);
          }
          await persistThread(peer, thread);
          return sentBubble;
        }
        await persistThread(peer, thread);
        if (peer === current.accountId) {
          const notes = readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, []);
          return notes.find((b) => b.id === msgId) ?? { id: msgId, from: current.accountId, text };
        }
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
    },

    async editMessage(threadKey, target, newText) {
      const current = requireSession();
      const trimmed = newText.trim();
      if (!trimmed) throw new Error("Message cannot be empty.");
      if (target.from !== current.accountId) {
        throw new Error("Only the original sender can edit this message.");
      }
      if (target.deleted || target.systemEvent) {
        throw new Error("Deleted messages cannot be edited.");
      }
      const targetId = messageKey(target);
      const nextRev = (target.editRev ?? 0) + 1;
      const editedAt = new Date().toISOString();
      const thread = threads.get(threadKey);
      let controlTs: string | undefined;
      if (thread?.mls) {
        await syncDirectory();
        assertLocalDeviceActive();
        await syncThreadDevices(threadKey, true);
        const mls = requireEngine();
        const previous = thread.mls;
        const encrypted = await mls.encryptBytes(
          thread.mls,
          encodeEditMessage({ targetId, rev: nextRev, body: trimmed, editedAt }),
        );
        thread.mls = encrypted.state;
        try {
          if (threadKey === current.accountId) {
            if (apiSession && isRemoteTopicId(thread.topicId)) {
              try {
                const posted = await submitEnvelope(thread.topicId, encrypted.envelope, true);
                controlTs = posted.consensusTimestamp;
              } catch {
                // Keep local self-chat edit even if relay submit fails.
              }
            }
          } else {
            const posted = await submitEnvelope(thread.topicId, encrypted.envelope, true);
            controlTs = posted.consensusTimestamp;
          }
          await persistThread(threadKey, thread);
        } catch (cause) {
          thread.mls = previous;
          throw cause;
        }
      }
      const existingList =
        threadKey === current.accountId
          ? readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, [])
          : cachedBubblesFor(current.accountId, threadKey);
      const baseList = existingList.some((item) => messageKey(item) === targetId)
        ? existingList
        : [...existingList, target];
      const applied = applyEditToBubbles(
        baseList,
        { targetId, rev: nextRev, body: trimmed, editedAt },
        current.accountId,
        controlTs,
      );
      const updated = applied.updated ?? {
        ...target,
        text: trimmed,
        editedAt,
        editRev: nextRev,
        editHistory: [
          ...(target.editHistory ?? [
            { rev: 0, text: target.text ?? "", editedAt: sentAtFromBubble(target) },
          ]),
          { rev: nextRev, text: trimmed, editedAt, ...(controlTs ? { consensusTimestamp: controlTs } : {}) },
        ],
      };
      if (session?.accountId === current.accountId) {
        writeCachedBubblesForThread(current.accountId, threadKey, applied.bubbles);
        persistMessageUx(current.accountId, threadKey, updated, {
          text: updated.text,
          editedAt: updated.editedAt,
          editRev: updated.editRev,
          editHistory: updated.editHistory,
          reactions: updated.reactions,
        });
      }
      return updated;
    },

    async deleteMessageForEveryone(threadKey, target) {
      const current = requireSession();
      if (target.from !== current.accountId) {
        throw new Error("Only the original sender can delete this message for everyone.");
      }
      const targetId = messageKey(target);
      const deletedAt = new Date().toISOString();
      const thread = threads.get(threadKey);
      if (thread?.mls) {
        await syncDirectory();
        assertLocalDeviceActive();
        await syncThreadDevices(threadKey, true);
        const mls = requireEngine();
        const previous = thread.mls;
        const encrypted = await mls.encryptBytes(
          thread.mls,
          encodeDeleteMessage({ targetId, deletedAt }),
        );
        thread.mls = encrypted.state;
        try {
          if (threadKey === current.accountId) {
            if (apiSession && isRemoteTopicId(thread.topicId)) {
              try {
                await submitEnvelope(thread.topicId, encrypted.envelope, true);
              } catch {
                // Keep local self-chat tombstone even if relay submit fails.
              }
            }
          } else {
            await submitEnvelope(thread.topicId, encrypted.envelope, true);
          }
          await persistThread(threadKey, thread);
        } catch (cause) {
          thread.mls = previous;
          throw cause;
        }
      }
      const existingList =
        threadKey === current.accountId
          ? readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, [])
          : cachedBubblesFor(current.accountId, threadKey);
      const applied = applyDeleteToBubbles(
        existingList,
        { targetId, deletedAt },
        current.accountId,
      );
      const updated =
        applied.updated ??
        purgeDeletedBubble(target, {
          deletedAt,
          deletedBy: current.accountId,
          deletedScope: "everyone",
        });
      if (session?.accountId === current.accountId) {
        if (applied.status === "applied") {
          writeCachedBubblesForThread(current.accountId, threadKey, applied.bubbles);
        }
        persistMessageUx(current.accountId, threadKey, updated, {
          deleted: true,
          deletedAt,
          deletedBy: current.accountId,
          deletedScope: "everyone",
        });
      }
      return updated;
    },

    deleteMessageForMe(threadKey, target) {
      const current = requireSession();
      const targetId = messageKey(target);
      const deletedAt = new Date().toISOString();
      const updated = purgeDeletedBubble(target, {
        deletedAt,
        deletedBy: current.accountId,
        deletedScope: "me",
      });
      const existingList =
        threadKey === current.accountId
          ? readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, [])
          : cachedBubblesFor(current.accountId, threadKey);
      const nextList = existingList.map((item) =>
        messageKey(item) === targetId ? updated : item,
      );
      writeCachedBubblesForThread(current.accountId, threadKey, nextList);
      persistMessageUx(current.accountId, threadKey, updated, {
        deleted: true,
        deletedAt,
        deletedBy: current.accountId,
        deletedScope: "me",
      });
      return updated;
    },

    async sendHbar(peer, tinybars, options) {
      return sendHbarInternal(peer, tinybars, options);
    },

    async announcePayment(peer, transactionId, tinybars) {
      await announcePaymentInternal(peer, transactionId, tinybars, "confirmed");
    },

    async resumePendingPayments() {
      await resumePendingPaymentsInternal();
    },

    async retryPayment(peer, transactionId, options) {
      const current = requireSession();
      const pending = getPendingPayment(current.accountId, transactionId);
      if (!pending) {
        const earlier = cachedBubblesFor(current.accountId, peer).find(
          (bubble) => bubble.transactionId && paymentTransactionIdsEqual(bubble.transactionId, transactionId),
        );
        if (earlier?.paymentError === PAYMENT_ORPHAN_UNCERTAIN_MESSAGE || earlier?.paymentRetryable === false) {
          throw Object.assign(
            new Error("That earlier payment's status is uncertain. Check HashScan before sending again."),
            {
              paymentUiMessage: "That earlier payment's status is uncertain. Check HashScan before sending again.",
            },
          );
        }
        throw withPaymentOutcome("That payment is no longer pending.", "unsent");
      }
      let receipt: Awaited<ReturnType<MirrorClient["getTransaction"]>>;
      try {
        receipt = await mirror.getTransaction(pending.transactionId);
      } catch {
        throw withPaymentOutcome(
          "The mirror node could not be checked. Retry is blocked until the payment can be rechecked.",
          "unsent",
        );
      }
      const terminalFailure = Boolean(receipt?.result && receipt.result !== "SUCCESS");
      const expiredMissing = receipt === null && paymentOrphanMayHaveFailed(pending.transactionId);
      if (receipt) {
        const verified = verifyPaymentClaim(
          {
            transactionId: pending.transactionId,
            tinybars: pending.tinybars,
            from: pending.from,
            to: pending.to,
            network: pending.network,
          },
          receipt,
        );
        if (verified.status === "confirmed") {
          return finalizeConfirmedPayment(
            pending.conversation,
            pending.transactionId,
            parseTinybarsAmount(pending.tinybars),
            verified.receipt.consensusTimestamp,
          );
        }
      }
      if (receipt === null && !terminalFailure && paymentMayHaveExpired(pending.transactionId) && !options?.confirmResend) {
        throw Object.assign(
          new Error(paymentUncertainConfirmMessage(formatTinybars(parseTinybarsAmount(pending.tinybars)))),
          {
            paymentFailure: PAYMENT_RESEND_CONFIRM,
            paymentConfirmToken: paymentConfirmGeneration(current.accountId, parsePaymentAccount(peer)),
          },
        );
      }
      if (
        (pending.status === "rejected" ||
          pending.status === "failed" ||
          pending.status === "confirming" ||
          pending.status === "pending" ||
          pending.status === "uncertain") &&
        (terminalFailure || expiredMissing || (receipt === null && Boolean(options?.confirmResend) && paymentMayHaveExpired(pending.transactionId)))
      ) {
        const sent = await sendHbarInternal(peer, parseTinybarsAmount(pending.tinybars), {
          confirmResend: options?.confirmResend,
          confirmToken: options?.confirmToken,
          replaceTransactionId: transactionId,
        });
        return (
          sent.bubble ?? {
            from: current.accountId,
            amount: formatTinybars(sent.tinybars),
            transactionId: sent.transactionId,
            paymentStatus: sent.status,
          }
        );
      }
      await resumePendingPaymentsInternal();
      const updated = cachedBubblesFor(current.accountId, peer).find(
        (bubble) => bubble.transactionId && paymentTransactionIdsEqual(bubble.transactionId, transactionId),
      );
      if (updated) return updated;
      const still = getPendingPayment(current.accountId, transactionId);
      if (!still) throw new Error("That payment is no longer pending.");
      return paymentBubbleFromPending(
        still,
        still.status === "confirmed" ? "confirmed" : "confirming",
        PAYMENT_TIMEOUT_MESSAGE,
      );
    },

    dismissPayment(peer, transactionId) {
      const current = requireSession();
      const list = cachedBubblesFor(current.accountId, peer);
      const target = list.find(
        (bubble) => bubble.transactionId && paymentTransactionIdsEqual(bubble.transactionId, transactionId),
      );
      if (!target) return null;
      const dismissed = { ...target, deleted: true, deletedAt: new Date().toISOString(), deletedScope: "me" as const };
      writeCachedBubblesForThread(
        current.accountId,
        peer,
        list.map((bubble) => (bubble === target ? dismissed : bubble)),
      );
      notifyRealtime();
      return dismissed;
    },

    async pollInbox(pollOptions) {
      return pollInboxInternal(pollOptions?.interactiveDeviceLink !== false);
    },

    async listDevices() {
      const current = requireSession();
      await syncDirectory();
      const rows = deviceRows(
        bindings,
        revoked,
        current.accountId,
        engine?.device.deviceId ?? null,
      );
      if (!apiSession) {
        return rows.map((row) => {
          const deviceLabel = deviceLabels.get(row.deviceId);
          return deviceLabel ? { ...row, deviceLabel } : row;
        });
      }
      try {
        const listed = await apiSession.client.devicesList();
        for (const item of listed) {
          const deviceLabel = readServerDeviceLabel(item);
          if (deviceLabel) deviceLabels.set(item.deviceId, deviceLabel);
        }
      } catch {
        // Directory labels still apply when the device list is unavailable.
      }
      return rows.map((row) => {
        const deviceLabel = deviceLabels.get(row.deviceId);
        return deviceLabel ? { ...row, deviceLabel } : row;
      });
    },

    currentDeviceId() {
      return engine?.device.deviceId ?? null;
    },

    async revokeDevice(deviceId) {
      const current = requireSession();
      if (!apiSession) throw new Error(MISSING_API_NOTICE);
      if (!activeDirectoryTopic) throw new Error(MISSING_API_NOTICE);
      await syncDirectory();
      const target = bindings.find(
        (binding) =>
          binding.account === current.accountId &&
          binding.deviceId === deviceId &&
          !revoked.has(`${binding.account}/${binding.deviceId}`),
      );
      if (!target) throw new Error("That device is not an active bound device of this account.");
      const account = await mirror.getAccount(current.accountId);
      if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
        throw new Error("This account key type cannot sign a Gram device revocation.");
      }
      const signed = await signWalletRevocation(current, {
        network: "mainnet",
        account: current.accountId,
        deviceId: target.deviceId,
        deviceSigningKeyHex: target.deviceSigningKeyHex,
        dirTopic: activeDirectoryTopic,
        issuedAt: utcStamp(new Date()),
        nonce: nonceHex(),
      });
      const text = signed.text;
      const body = new Uint8Array(
        encodeKeyRevokeBody({
          v: 1,
          by: "wallet",
          kt: account.keyType === "ED25519" ? "ed25519" : "ecdsa",
          text,
          sig: signed.signatureMapB64url,
        }),
      );
      await explicitApiClient(apiSession).devicesRevoke({
        envelope: encodeBase64Url(
          encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
        ),
      });
      if (deviceId === engine?.device.deviceId) {
        topicSync?.stop();
        topicSync = null;
        resetTyping();
        apiSession.clear();
      }
      resetDirectoryState();
      await syncDirectory();
    },

    async loadReceipts(conversationId) {
      if (!apiSession) return;
      try {
        const res = await apiSession.client.conversationsReceiptsGet(conversationId);
        if (res.topicId) {
          topicConversationIds.set(res.topicId, res.conversationId);
          setConversationReceipts(res.topicId, res.receipts);
        }
      } catch {
        // Non-fatal: receipts are best-effort.
      }
    },

    async ackReceipts(conversationId, body) {
      if (!apiSession || !session) return;
      const allowSeen = readGramSettings(session.accountId).sendReadReceipts;
      const payload: { deliveredSeq?: number; seenSeq?: number } = {};
      if (typeof body.deliveredSeq === "number" && body.deliveredSeq > 0) {
        payload.deliveredSeq = body.deliveredSeq;
      }
      if (allowSeen && typeof body.seenSeq === "number" && body.seenSeq > 0) {
        payload.seenSeq = body.seenSeq;
      }
      if (payload.deliveredSeq === undefined && payload.seenSeq === undefined) return;
      try {
        const res = await apiSession.client.conversationsReceiptsAck(conversationId, payload);
        if (res.topicId) {
          topicConversationIds.set(res.topicId, res.conversationId);
          setConversationReceipts(res.topicId, [res.receipt]);
        }
      } catch {
        // Non-fatal: receipts are best-effort.
      }
    },

    getTypingIndicators() {
      return typing;
    },
    subscribeTypingSession(listener: () => void) {
      typingSessionListeners.add(listener);
      return () => {
        typingSessionListeners.delete(listener);
      };
    },
    async getReadReceiptsSetting() {
      const accountId = session?.accountId ?? null;
      if (!apiSession) return readGramSettings(accountId).sendReadReceipts;
      try {
        const res = await apiSession.client.readReceiptsSettingsGet();
        if (accountId) writeGramSettings(accountId, { sendReadReceipts: res.readReceipts });
        return res.readReceipts;
      } catch {
        return readGramSettings(accountId).sendReadReceipts;
      }
    },

    async loadReadReceiptsSetting() {
      if (!apiSession) throw new Error("Not signed in to Gram.");
      const accountId = session?.accountId ?? null;
      const res = await apiSession.client.readReceiptsSettingsGet();
      if (accountId) writeGramSettings(accountId, { sendReadReceipts: res.readReceipts });
      return res.readReceipts;
    },

    async getTypingIndicatorsSetting() {
      if (!apiSession || !apiUrl) return null;
      try {
        const res = await apiSession.client.typingIndicatorsSettingsGet();
        return typeof res.typingIndicators === "boolean" ? res.typingIndicators : null;
      } catch {
        return null;
      }
    },

    async setTypingIndicatorsSetting(typingIndicators) {
      if (!apiSession || !apiUrl) return typingIndicators;
      const res = await apiSession.client.typingIndicatorsSettingsUpdate({ typingIndicators });
      return res.typingIndicators;
    },

    async setReadReceiptsSetting(readReceipts) {
      const accountId = session?.accountId ?? null;
      if (accountId) writeGramSettings(accountId, { sendReadReceipts: readReceipts });
      if (!apiSession) return readReceipts;
      const res = await apiSession.client.readReceiptsSettingsUpdate({ readReceipts });
      if (accountId) writeGramSettings(accountId, { sendReadReceipts: res.readReceipts });
      return res.readReceipts;
    },

    async listDevicesWithWallet(wallet) {
      if (!apiUrl) throw new Error(MISSING_API_NOTICE);
      const base = apiUrl.replace(/\/$/, "");
      const account = await mirror.getAccount(wallet.accountId);
      if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
        throw new Error("This account key type cannot manage Gram devices.");
      }
      const keyType = account.keyType === "ED25519" ? "ed25519" : "ecdsa";
      const chRes = await baseFetch(`${base}/v1/devices/manage/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: wallet.accountId, action: "list" }),
      });
      if (!chRes.ok) throw new Error("Could not prepare device list challenge.");
      const ch = (await chRes.json()) as { nonce: string; text: string };
      const signed = await signWalletManageDevices(wallet, ch.text);
      const listRes = await baseFetch(`${base}/v1/devices/manage/list`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          account: wallet.accountId,
          nonce: ch.nonce,
          sig: signed.signatureMapB64url,
          keyType,
        }),
      });
      if (!listRes.ok) throw new Error("Could not load devices for this account.");
      const data = (await listRes.json()) as {
        devices: Array<{ deviceId: string; name: string; linkedAt: string; lastSeen: string }>;
      };
      return data.devices ?? [];
    },

    async revokeDeviceWithWallet(wallet, deviceId) {
      if (!apiUrl) throw new Error(MISSING_API_NOTICE);
      const base = apiUrl.replace(/\/$/, "");
      const account = await mirror.getAccount(wallet.accountId);
      if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
        throw new Error("This account key type cannot revoke a Gram device.");
      }
      const keyType = account.keyType === "ED25519" ? "ed25519" : "ecdsa";
      const chRes = await baseFetch(`${base}/v1/devices/manage/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ account: wallet.accountId, action: "revoke", deviceId }),
      });
      if (!chRes.ok) throw new Error("Could not prepare device revoke challenge.");
      const ch = (await chRes.json()) as { nonce: string; text: string };
      const signed = await signWalletManageDevices(wallet, ch.text);
      const envelope = encodeBase64Url(
        encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.KEY_REVOKE,
          offchain: false,
          body: encodeKeyRevokeBody({
            v: 1,
            by: "wallet",
            kt: keyType,
            text: ch.text,
            sig: signed.signatureMapB64url,
          }),
        }),
      );
      const revRes = await baseFetch(`${base}/v1/devices/revoke-wallet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          account: wallet.accountId,
          deviceId,
          nonce: ch.nonce,
          sig: signed.signatureMapB64url,
          keyType,
          envelope,
        }),
      });
      if (!revRes.ok) throw new Error("Could not revoke that device.");
      resetDirectoryState();
    },

    listGroups() {
      return [...groups.values()];
    },

    async createGroup(name, members) {
      // Consume any pending channel binding immediately so a failure below can never
      // leak it into a later, unrelated group creation.
      const channelBinding = pendingChannelBinding;
      pendingChannelBinding = null;
      const current = requireSession();
      const epoch = lifecycle;
      const stale = () => isStale(epoch, current.accountId);
      const changed = () => new Error("Your Gram session changed while creating the group.");
      if (!apiSession) throw new Error(MISSING_API_NOTICE);
      const parsed = parseMemberAccounts(members, current.accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      for (const member of parsed.members) watchedAccounts.add(member);
      await syncDirectory();
      if (stale()) throw changed();
      const peers = await collectPeerDevices(parsed.members, true);
      if (stale()) throw changed();
      const mls = requireEngine();
      const membersForApi = [...new Set([current.accountId, ...parsed.members])];
      const groupApi = explicitApiClient(apiSession);
      // Many servers exist only in local storage (created before backend registration, or
      // while offline). Only attach the server and channel ids when the backend confirms
      // the server exists and this account administers it.
      let attachBinding = false;
      if (channelBinding?.verified) {
        attachBinding = true;
      } else if (channelBinding) {
        try {
          const lookup = apiSession;
          const backendServer = await passiveClientCall<{ id: string; owner: string }>(
            lookup,
            "serversGet",
            channelBinding.serverId,
          );
          if (isStale(epoch, current.accountId)) throw changed();
          if (backendServer && backendServer.id === channelBinding.serverId) {
            if (backendServer.owner === current.accountId) {
              attachBinding = true;
            } else {
              // This endpoint is only available to backend owners and admins.
              await passiveClientCall(lookup, "serversPending", channelBinding.serverId);
              attachBinding = true;
            }
          }
        } catch (cause) {
          if (stale()) throw changed();
          if (
            !(cause instanceof ApiError) ||
            (cause.status !== 403 && cause.status !== 404)
          ) {
            throw new ChannelServerLookupError(cause);
          }
          // Unknown, local-only, or inaccessible server: keep the previous request shape.
          attachBinding = false;
        }
      }
      if (stale()) throw changed();
      const trimmedName = name.trim();
      const nameField = trimmedName ? { name: trimmedName } : {};
      let created: { conversationId: string; topicId: string };
      if (attachBinding && channelBinding) {
        try {
          created = await groupApi.groupsCreate({
            ...nameField,
            members: membersForApi,
            serverId: channelBinding.serverId,
            channelId: channelBinding.channelId,
          });
        } catch (cause) {
          if (!(cause instanceof ApiError) || (cause.status !== 403 && cause.status !== 404)) throw cause;
          if (stale()) throw changed();
          // The backend rejected the server binding before creating anything.
          created = await groupApi.groupsCreate({ ...nameField, members: membersForApi });
        }
      } else {
        created = await groupApi.groupsCreate({ ...nameField, members: membersForApi });
      }
      if (stale()) throw changed();
      const opened = await mls.createGroup(peers.devices);
      if (stale()) throw changed();
      if (opened.commitEnvelope.byteLength > 0) {
        await submitEnvelope(created.topicId, opened.commitEnvelope, true);
        if (stale()) throw changed();
        const welcome = frameWelcomeForTopic(created.topicId, opened.welcomeBytes, opened.tree);
        for (const inbox of peers.inboxes) {
          await submitEnvelope(inbox, welcome, true);
          if (stale()) throw changed();
        }
      }
      const group: GroupRecord = {
        id: created.conversationId,
        name: trimmedName || fallbackGroupName(parsed.members, current.accountId),
        topicId: created.topicId,
        owner: current.accountId,
        members: [current.accountId, ...parsed.members],
        kind: "group",
      };
      if (stale()) {
        // Created on the server for this account, but the session changed meanwhile:
        // save it only into this account's own storage and never into shared state.
        mergeStoredGroups(current.accountId, [group]);
        return group;
      }
      hydrateLocalGroups(current.accountId);
      groups.set(group.id, group);
      persistGroups(current.accountId);
      const thread = {
        topicId: created.topicId,
        mls: opened.state,
        cursor: 0,
        startedAt: nowConsensusTimestamp(),
      };
      threads.set(`group:${group.id}`, thread);
      await persistThread(`group:${group.id}`, thread);
      if (stale()) return group;
      const starts = readAccountJson<Record<string, string>>(
        THREAD_START_KEY,
        current.accountId,
        {},
      );
      starts[created.topicId] = thread.startedAt;
      writeAccountJson(THREAD_START_KEY, current.accountId, starts);
      topicSync?.update(watchedTopics());
      notifyRealtime();
      return group;
    },

    async renameGroup(groupId, name) {
      const current = requireSession();
      const epoch = lifecycle;
      const stale = () => isStale(epoch, current.accountId);
      const group = groups.get(groupId);
      if (!group) throw new Error("Group not found.");
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Group name cannot be empty.");
      let nextName = trimmed;
      if (apiSession && isRemoteTopicId(group.topicId)) {
        const updated = await explicitApiClient(apiSession).conversationsUpdate(group.id, {
          name: trimmed,
        });
        if (stale()) throw new Error("Your Gram session changed while renaming the group.");
        if (updated.name) nextName = updated.name;
      }
      const latest = groups.get(groupId) ?? group;
      const remote = Boolean(apiSession && isRemoteTopicId(group.topicId));
      const next: GroupRecord = {
        ...latest,
        name: nextName,
        ...(remote ? { pendingName: nextName } : {}),
      };
      groups.set(group.id, next);
      replaceGroupSettingsName(current.accountId, group.id, nextName);
      persistGroups(current.accountId);
      return next;
    },

    async addGroupMembers(groupId, members, addOptions) {
      return addGroupMembersInternal(groupId, members, addOptions?.allowPending === true);
    },

    listPendingGroupMembers(groupId) {
      const current = session;
      if (!current) return [];
      const group = groups.get(groupId);
      const seen = new Set<string>();
      const out: AccountId[] = [];
      if (group?.role === "member" && !isGroupAdmin(group, current.accountId)) return [];
      for (const list of [
        serverPendingByGroup.get(groupId) ?? [],
        readPendingGroupMembers(current.accountId, groupId),
      ]) {
        for (const item of list) {
          if (seen.has(item.accountId)) continue;
          if (group && group.members.includes(item.accountId as AccountId)) continue;
          if (group && isRemovedPending(group, item)) continue;
          seen.add(item.accountId);
          out.push(item.accountId as AccountId);
        }
      }
      return out;
    },

    cancelPendingGroupMember(groupId, account) {
      const current = session;
      if (!current) return;
      const group = groups.get(groupId);
      if (group && !isGroupAdmin(group, current.accountId)) return;
      removePendingGroupMember(current.accountId, groupId, account);
      const currentServer = serverPendingByGroup.get(groupId);
      if (currentServer) {
        const filtered = currentServer.filter((item) => item.accountId !== account);
        if (filtered.length > 0) serverPendingByGroup.set(groupId, filtered);
        else serverPendingByGroup.delete(groupId);
      }
      emitGroups();
      if (apiSession && group && isRemoteTopicId(group.topicId)) {
        void explicitApiClient(apiSession)
          .conversationsPendingRemove(group.id, account)
          .catch(() => undefined);
      }
    },

    async retryPendingGroupMembers() {
      const current = session;
      if (!current) return;
      await retryPendingGroupMembersInternal(lifecycle, current.accountId);
    },

    async setGroupPhoto(groupId, photo) {
      const current = requireSession();
      const epoch = lifecycle;
      const stale = () => isStale(epoch, current.accountId);
      const group = groups.get(groupId);
      if (!group) throw new Error("Group not found.");
      if (!isGroupAdmin(group, current.accountId)) {
        throw new Error("Only the group admin can change the group photo.");
      }
      if (photo !== null && !isValidGroupAvatarDataUrl(photo)) {
        throw new Error("Please choose a JPEG, PNG, or WebP image (40 KB or smaller).");
      }
      persistGroupSettings(current.accountId, group.id, { avatarDataUrl: photo });
      const thread = threads.get(`group:${groupId}`);
      if (!apiSession || !isRemoteTopicId(group.topicId)) return;

      // Persist avatar on the server so it syncs across devices and reaches future joiners.
      const updated = await explicitApiClient(apiSession).conversationsUpdate(group.id, {
        avatar: photo,
      });
      if (stale()) throw new Error("Your Gram session changed while saving the group photo.");
      let persistedAvatar: string | null =
        updated.avatar !== undefined ? updated.avatar : photo;
      if (persistedAvatar !== null && !isValidGroupAvatarDataUrl(persistedAvatar)) {
        persistedAvatar = photo;
      }
      const persistedHash =
        persistedAvatar !== null ? await groupAvatarHash(persistedAvatar) : null;
      if (stale()) throw new Error("Your Gram session changed while saving the group photo.");
      const latest = groups.get(groupId) ?? group;
      avatarSyncRevision += 1;
      avatarRevisionByGroup.set(latest.id, avatarSyncRevision);
      if (persistedAvatar !== null && persistedHash) {
        avatarCache.set(avatarCacheKey(current.accountId, persistedHash), persistedAvatar);
      }
      const nextGroup: GroupRecord = { ...latest, lastServerAvatar: persistedAvatar };
      delete nextGroup.pendingAvatar;
      groups.set(latest.id, nextGroup);
      persistGroups(current.accountId);

      // Keep the encrypted photo notice behavior on the group topic for live members when MLS is ready.
      if (!thread?.mls) return;
      await syncDirectory();
      if (stale()) throw new Error("Your Gram session changed while saving the group photo.");
      assertLocalDeviceActive();
      await syncThreadDevices(`group:${group.id}`, true);
      if (stale()) throw new Error("Your Gram session changed while saving the group photo.");
      const mls = requireEngine();
      for (const part of encodeGroupPhotoParts(photo)) {
        const previous = thread.mls;
        if (!previous) break;
        const sealed = await mls.encryptBytes(previous, encodeTextMessage(part));
        thread.mls = sealed.state;
        try {
          await submitEnvelope(thread.topicId, sealed.envelope, true);
        } catch (cause) {
          thread.mls = previous;
          throw cause;
        }
        if (stale()) return;
      }
      await persistThread(`group:${group.id}`, thread);
    },

    async removeGroupMember(groupId, account) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      if (parsed.accountId === current.accountId) {
        throw new Error("Leave the group instead of removing yourself.");
      }
      const thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) throw new Error("Open the group after messaging is ready.");
      const mlsAdmins = policyAdminsFromState(thread.mls);
      if (mlsAdmins.size > 0) {
        if (!mlsAdmins.has(current.accountId)) {
          throw new Error("Only the group owner or an admin can remove members.");
        }
        if (mlsAdmins.has(parsed.accountId)) {
          throw new Error("Group owners and admins cannot be removed.");
        }
      } else if (group.owner !== current.accountId) {
        throw new Error("Only the group owner can remove members.");
      }
      const mls = requireEngine();
      const remEpoch = lifecycle;
      const remStale = () => isStale(remEpoch, current.accountId);
      const remOutcome = await submitOrderedCommit(
        current.accountId,
        `group:${groupId}`,
        true,
        remStale,
        async (state) => {
          const currentAdmins = policyAdminsFromState(state);
          if (currentAdmins.size > 0) {
            if (!currentAdmins.has(current.accountId)) {
              throw new Error("Only the group owner or an admin can remove members.");
            }
            if (currentAdmins.has(parsed.accountId)) {
              throw new Error("Group owners and admins cannot be removed.");
            }
          }
          if (!accountsFromState(state).includes(parsed.accountId)) return null;
          const removed = await mls.removeAccounts(state, [parsed.accountId]);
          return {
            state: removed.state,
            commitEnvelope: removed.commitEnvelope,
            inboxes: [],
          };
        },
      );
      if (remOutcome === "stale") return group;
      const removedAccount = parsed.accountId;
      const blocked = new Set(group.removedMembers?.[removedAccount] ?? []);
      for (const item of [
        ...(serverPendingByGroup.get(group.id) ?? []),
        ...readPendingGroupMembers(current.accountId, group.id),
      ]) {
        if (item.accountId === removedAccount) blocked.add(item.invitedAt);
      }
      group.removedMembers = { ...(group.removedMembers ?? {}), [removedAccount]: [...blocked] };
      removePendingGroupMember(current.accountId, group.id, removedAccount);
      dropServerPending(group.id, removedAccount);
      group.members = group.members.filter((item) => item !== parsed.accountId);
      groups.set(group.id, group);
      persistGroups(current.accountId);
      await persistThread(`group:${group.id}`, thread);
      return group;
    },

    async leaveGroup(groupId) {
      const current = requireSession();
      const leavingAccount = current.accountId;
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      const thread = threads.get(`group:${groupId}`);
      if (thread?.mls && group.owner === current.accountId) {
        const others = group.members.filter((item) => item !== current.accountId);
        if (others.length > 0) {
          const mls = requireEngine();
          const removed = await mls.removeAccounts(thread.mls, [current.accountId]);
          await submitEnvelope(thread.topicId, removed.commitEnvelope, true);
        }
      }
      groups.delete(groupId);
      threads.delete(`group:${groupId}`);
      persistGroups(current.accountId);
      // Leaving hides the group from this account's chat list on every device.
      updateThreadPrefs(leavingAccount, "group:" + groupId, { deleted: true, markedUnread: false });
      void pushThreadState("group:" + groupId, { hidden: true, markedUnread: false });
    },

    async loadGroupThread(groupId, groupOptions) {
      const group = groups.get(groupId);
      if (!group) return [];
      return this.loadThread(`group:${groupId}`, groupOptions);
    },

    async sendGroupText(groupId, text, id) {
      let thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) {
        await ensureSoloGroupMls(groupId);
        thread = threads.get(`group:${groupId}`);
      }
      if (!thread?.mls) throw new Error("Open the group after both wallets are ready.");
      await syncDirectory();
      assertLocalDeviceActive();
      await syncThreadDevices(`group:${groupId}`, true);
      const mls = requireEngine();
      const previous = thread.mls;
      const msgId = id ?? crypto.randomUUID();
      const encrypted = await mls.encryptBytes(thread.mls, encodeTextMessage(text, msgId));
      thread.mls = encrypted.state;
      try {
        const posted = await submitEnvelope(thread.topicId, encrypted.envelope, true);
        const sentBubble: ChatBubble | undefined = session
          ? { id: msgId, from: session.accountId, text, consensusTimestamp: posted.consensusTimestamp }
          : undefined;
        if (session && sentBubble) {
          rememberBubbles(session.accountId, `group:${groupId}`, [sentBubble]);
        }
        await persistThread(`group:${groupId}`, thread);
        return sentBubble;
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
    },

    async sendAttachment(target, file, onProgress) {
      if (!liveBlobs.configured) throw new Error(MISSING_BLOB_STORE_NOTICE);
      assertAttachmentPlaintextSize(file.size);
      const threadKey = target.kind === "dm" ? target.peer : `group:${target.groupId}`;
      const thread = threads.get(threadKey);
      if (!thread?.mls) throw new Error("Open the conversation before sending an attachment.");
      await syncDirectory();
      assertLocalDeviceActive();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encrypted = encryptAttachmentBytes(bytes);
      onProgress?.(0.15);
      // Explicit user action: blob presign auth recovery may re-prompt after a rejection.
      const uploadBlobs =
        apiSession && !blobStore.configured
          ? createApiBlobStore(explicitApiClient(apiSession), fetchImpl)
          : liveBlobs;
      const uploaded = await uploadBlobs.uploadAttachment(
        encrypted.ciphertext,
        encrypted.ctSha256,
        (ratio) => {
          onProgress?.(0.15 + ratio * 0.7);
        },
      );
      const desc = attachmentDescriptor({
        blobId: uploaded.blobId,
        encrypted,
        mime: file.type || "application/octet-stream",
        name: file.name,
      });
      await syncDirectory();
      await syncThreadDevices(threadKey, true);
      const mls = requireEngine();
      const previous = thread.mls;
      const sealed = await mls.encryptBytes(thread.mls, encodeAttachMessage(desc));
      thread.mls = sealed.state;
      try {
        await submitEnvelope(thread.topicId, sealed.envelope, true);
        await persistThread(threadKey, thread);
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
      onProgress?.(1);
      return {
        from: requireSession().accountId,
        attachment: desc,
      };
    },

    async downloadAttachment(desc, onProgress) {
      if (!liveBlobs.configured) throw new Error(MISSING_BLOB_STORE_NOTICE);
      const ciphertext = await liveBlobs.downloadAttachment(desc.blob, onProgress);
      return decryptAttachmentBytes(ciphertext, desc);
    },

    blobStoreConfigured() {
      return liveBlobs.configured;
    },

    apiConfigured() {
      return Boolean(apiSession);
    },

    relayNotice() {
      return apiSession ? null : MISSING_API_NOTICE;
    },

    listServers() {
      return session ? listServers(session.accountId) : [];
    },

    onCommunities(listener) {
      communityListeners.add(listener);
      listener(session ? listServers(session.accountId) : []);
      return () => {
        communityListeners.delete(listener);
      };
    },

    async refreshCommunities() {
      const current = requireSession();
      if (!apiSession) return listServers(current.accountId);
      const epoch = lifecycle;
      const api = apiSession;
      const before = new Map(
        [...groups.values()]
          .filter((group) => group.serverId)
          .map((group) => [group.id, group.serverId!]),
      );
      const result = await syncServerCommunities(epoch, current.accountId, api, true);
      if (isStale(epoch, current.accountId) || apiSession !== api) return result;
      // A kick sends no detach event. If a community disappeared, let the authoritative
      // conversation list decide which groups were revoked and which became standalone.
      const remaining = new Set(result.map((server) => server.id));
      if ([...before.values()].some((serverId) => !remaining.has(serverId))) {
        await syncServerGroups(epoch, current.accountId, api, false);
        if (!isStale(epoch, current.accountId) && apiSession === api) {
          topicSync?.update(watchedTopics());
        }
      }
      return result;
    },

    async createCommunity(input) {
      const current = requireSession();
      const trimmedName = input.name.trim();
      if (!trimmedName) throw new Error("Community name is required.");
      if (apiSession) {
        const created = await withApiAuth(() =>
          explicitApiClient(apiSession!).serversCreate({
            name: trimmedName,
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.icon ? { icon: input.icon } : {}),
            ...(input.avatar ? { avatar: input.avatar } : {}),
          }),
        );
        if (input.avatar && created.avatarHash) {
          communityAvatarCache.set(avatarCacheKey(current.accountId, created.avatarHash), input.avatar);
        }
        const record = mapApiServerToRecord(created, current.accountId, input.avatar ?? null);
        upsertServer(record, current.accountId);
        // Sync server groups so Announcements + General are immediately available locally.
        await syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {});

        emitCommunities();
        return record;
      }
      // Offline/local fallback
      const server = createServerRecord(trimmedName, current.accountId);
      server.description = input.description ?? "";
      server.icon = input.icon ?? null;
      server.avatarDataUrl = input.avatar ?? null;
      server.role = "owner";
      server.memberCount = 1;
      const ann = await this.createGroup("Announcements", []);
      ann.kind = "channel";
      ann.serverId = server.id;
      ann.isAnnouncement = true;
      ann.name = "Announcements";
      groups.set(ann.id, ann);
      const gen = await this.createGroup("General", []);
      gen.kind = "group";
      gen.serverId = server.id;
      gen.isAnnouncement = false;
      gen.name = "General";
      groups.set(gen.id, gen);
      persistGroups(current.accountId);
      server.announcementsConversationId = ann.id;
      server.generalConversationId = gen.id;
      server.channels = [{ id: ann.id, name: "Announcements", groupId: ann.id }];
      server.groups = [
        {
          id: ann.id,
          topicId: ann.topicId,
          name: "Announcements",
          avatarHash: null,
          isAnnouncement: true,
          memberCount: 1,
          isMember: true,
          isPending: false,
          role: "owner",
        },
        {
          id: gen.id,
          topicId: gen.topicId,
          name: "General",
          avatarHash: null,
          isAnnouncement: false,
          memberCount: 1,
          isMember: true,
          isPending: false,
          role: "owner",
        },
      ];
      upsertServer(server, current.accountId);
      emitCommunities();
      return server;
    },

    async updateCommunity(serverId, patch) {
      const current = requireSession();
      if (apiSession) {
        const updated = await withApiAuth(() =>
          explicitApiClient(apiSession!).serversUpdate(serverId, patch),
        );
        if (patch.avatar && updated.avatarHash) {
          communityAvatarCache.set(avatarCacheKey(current.accountId, updated.avatarHash), patch.avatar);
        }
        const existing = getServer(serverId, current.accountId) ?? undefined;
        const record = mapApiServerToRecord(
          updated,
          current.accountId,
          patch.avatar !== undefined ? patch.avatar : undefined,
          existing,
        );
        upsertServer(record, current.accountId);
        emitCommunities();
        return record;
      }
      const existing = getServer(serverId, current.accountId);
      if (!existing) throw new Error("Community not found.");
      const next: ServerRecord = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.avatar !== undefined ? { avatarDataUrl: patch.avatar } : {}),
      };
      upsertServer(next, current.accountId);
      emitCommunities();
      return next;
    },

    async deleteCommunity(serverId) {
      const current = requireSession();
      if (apiSession) {
        await withApiAuth(() => explicitApiClient(apiSession!).serversDelete(serverId));
        deleteServerRecord(serverId, current.accountId);
        await Promise.all([
          syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {}),
          syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {}),
        ]);
        emitCommunities();
        return;
      }
      deleteServerRecord(serverId, current.accountId);
      emitCommunities();
    },

    async leaveCommunity(serverId) {
      const current = requireSession();
      if (apiSession) {
        await withApiAuth(() => explicitApiClient(apiSession!).serversLeave(serverId));
        deleteServerRecord(serverId, current.accountId);
        await syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {});
        emitCommunities();
        return;
      }
      deleteServerRecord(serverId, current.accountId);
      emitCommunities();
    },

    async createCommunityGroup(serverId, name, avatar) {
      const current = requireSession();
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Group name is required.");
      if (apiSession) {
        const created = await withApiAuth(() =>
          explicitApiClient(apiSession!).serversGroupCreate(serverId, {
            name: trimmed,
            ...(avatar ? { avatar } : {}),
          }),
        );
        await Promise.all([
          syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {}),
          syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {}),
        ]);
        const local = groups.get(created.conversationId);
        if (local) return local;
        const fallback: GroupRecord = {
          id: created.conversationId,
          name: created.name,
          topicId: created.topicId,
          owner: current.accountId,
          members: [current.accountId],
          kind: "group",
          serverId,
          role: "owner",
        };
        groups.set(fallback.id, fallback);
        persistGroups(current.accountId);
        return fallback;
      }
      const group = await this.createGroup(trimmed, []);
      group.serverId = serverId;
      groups.set(group.id, group);
      persistGroups(current.accountId);
      const srv = getServer(serverId, current.accountId);
      if (srv) {
        srv.groups = [
          ...(srv.groups ?? []),
          {
            id: group.id,
            topicId: group.topicId,
            name: group.name,
            avatarHash: null,
            isAnnouncement: false,
            memberCount: group.members.length,
            isMember: true,
            isPending: false,
            role: "owner",
          },
        ];
        upsertServer(srv, current.accountId);
        emitCommunities();
      }
      return group;
    },

    async attachGroupToCommunity(serverId, groupId) {
      const current = requireSession();
      if (apiSession) {
        await withApiAuth(() =>
          explicitApiClient(apiSession!).serversGroupAttach(serverId, groupId),
        );
        await Promise.all([
          syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {}),
          syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {}),
        ]);
        return;
      }
      const group = groups.get(groupId);
      const srv = getServer(serverId, current.accountId);
      if (group && srv) {
        group.serverId = serverId;
        groups.set(group.id, group);
        persistGroups(current.accountId);
        if (!(srv.groups ?? []).some((g) => g.id === group.id)) {
          srv.groups = [
            ...(srv.groups ?? []),
            {
              id: group.id,
              topicId: group.topicId,
              name: group.name,
              avatarHash: null,
              isAnnouncement: false,
              memberCount: group.members.length,
              isMember: true,
              isPending: false,
              role: "owner",
            },
          ];
          upsertServer(srv, current.accountId);
          emitCommunities();
        }
      }
    },

    async detachGroupFromCommunity(serverId, groupId) {
      const current = requireSession();
      if (apiSession) {
        await withApiAuth(() =>
          explicitApiClient(apiSession!).serversGroupDetach(serverId, groupId),
        );
        await Promise.all([
          syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {}),
          syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {}),
        ]);
        return;
      }
      const srv = getServer(serverId, current.accountId);
      if (srv) {
        srv.groups = (srv.groups ?? []).filter((g) => g.id !== groupId);
        upsertServer(srv, current.accountId);
        emitCommunities();
      }
    },

    async joinCommunityGroup(serverId, groupId) {
      const current = requireSession();
      if (apiSession) {
        const result = await withApiAuth(() =>
          explicitApiClient(apiSession!).serversGroupJoin(serverId, groupId),
        );
        await syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {});
        return { status: result.status };
      }
      const srv = getServer(serverId, current.accountId);
      if (srv) {
        srv.groups = (srv.groups ?? []).map((g) =>
          g.id === groupId ? { ...g, isPending: true } : g,
        );
        upsertServer(srv, current.accountId);
        emitCommunities();
      }
      return { status: "pending" };
    },

    async createServer(name) {
      const current = requireSession();
      let backendId: string | undefined;
      if (apiSession) {
        const created = await explicitApiClient(apiSession).serversCreate({ name });
        backendId = created.id;
      }
      const server = createServerRecord(name, current.accountId, backendId);
      const channel = server.channels[0];
      if (channel) {
        pendingChannelBinding = backendId
          ? { serverId: backendId, channelId: channel.id, verified: true }
          : null;
        const group = await this.createGroup(`#${channel.name}`, []);
        group.kind = "channel";
        group.serverId = server.id;
        group.channelId = channel.id;
        group.name = `#${channel.name}`;
        groups.set(group.id, group);
        persistGroups(current.accountId);
        channel.groupId = group.id;
        upsertServer(server, current.accountId);
      }
      return getServer(server.id) ?? server;
    },

    async createChannel(serverId, name) {
      const current = requireSession();
      const server = addChannelRecord(serverId, name, current.accountId);
      const channel = server.channels[server.channels.length - 1];
      if (!channel) return server;
      const others = server.members.filter((account) => account !== current.accountId);
      pendingChannelBinding = { serverId: server.id, channelId: channel.id };
      let group: GroupRecord;
      try {
        group = await this.createGroup(`#${channel.name}`, others);
      } catch (cause) {
        if (cause instanceof ChannelServerLookupError) {
          // Remove only the local placeholder so a retry doesn't leave a duplicate channel.
          const latest = getServer(server.id, current.accountId);
          if (latest) {
            latest.channels = latest.channels.filter((item) => item.id !== channel.id);
            upsertServer(latest, current.accountId);
          }
        }
        throw cause;
      }
      group.kind = "channel";
      group.serverId = server.id;
      group.channelId = channel.id;
      group.name = `#${channel.name}`;
      groups.set(group.id, group);
      persistGroups(current.accountId);
      channel.groupId = group.id;
      return upsertServer(server, current.accountId);
    },

    async createInvite(serverId, options) {
      const current = requireSession();
      const targetConversationId = options?.targetConversationId;
      if (targetConversationId) {
        const target = groups.get(targetConversationId);
        if (
          !target ||
          target.serverId !== serverId ||
          target.kind !== "group" ||
          target.isAnnouncement
        ) {
          throw new Error("That group is not part of this community.");
        }
        if (!isGroupAdmin(target, current.accountId)) {
          throw new Error("Only the group owner can add members.");
        }
      }
      if (apiSession) {
        const created = await explicitApiClient(apiSession).serversInvite(
          serverId,
          targetConversationId ? { targetConversationId } : undefined,
        );
        const invite: InviteRecord = {
          code: created.code,
          serverId,
          createdBy: current.accountId,
          createdAt: new Date().toISOString(),
          expiresAt: created.expires,
        };
        saveInvites([...listInvites(current.accountId).filter((item) => item.code !== invite.code), invite], current.accountId);
        return { invite, url: inviteUrl(invite.code) };
      }
      // Local-only fallback (no API session): community admins create community links.
      // A group admin who is not a community admin may still create a link for their group.
      let invite: InviteRecord;
      try {
        invite = createInviteRecord(serverId, current.accountId);
      } catch (cause) {
        if (!targetConversationId) throw cause;
        invite = {
          code: encodeBase64Url(crypto.getRandomValues(new Uint8Array(16))),
          serverId,
          createdBy: current.accountId,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        };
      }
      return { invite, url: inviteUrl(invite.code) };
    },

    async revokeInvite(serverId, code) {
      requireSession();
      if (apiSession) {
        await explicitApiClient(apiSession).serversInviteRevoke(serverId, code);
      }
    },

    async createGroupInvite(groupId) {
      const current = requireSession();
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      if (group.owner !== current.accountId) {
        throw new Error("Only the group owner can create an invite link.");
      }
      const expiresAt = new Date(Date.now() + GROUP_INVITE_TTL_MS).toISOString();
      if (apiSession) {
        try {
          const created = await explicitApiClient(apiSession).invitesCreate({
            conversationId: group.id,
            expiresAt,
          });
          const invite: InviteRecord = {
            code: created.code,
            serverId: "",
            conversationId: group.id,
            createdBy: current.accountId,
            createdAt: new Date().toISOString(),
            expiresAt: created.expires || expiresAt,
          };
          saveInvites([...listInvites(current.accountId).filter((item) => item.code !== invite.code), invite]);
          return { invite, url: inviteUrl(invite.code) };
        } catch (cause) {
          if (!isNetworkOrOfflineError(cause)) throw cause;
        }
      }
      const invite = createGroupInviteRecord(group.id, current.accountId, { expiresAt });
      return { invite, url: inviteUrl(invite.code) };
    },

    lookupInvite(code) {
      return lookupInvite(code, session?.accountId);
    },

    async lookupInviteRemote(code) {
      if (!apiSession) return lookupInvite(code);
      try {
        const invite = await apiSession.client.invitesGet(code);
        const expired = invite.expired || isInviteExpired(invite.expires);
        return {
          code: invite.code,
          serverId: invite.serverId ?? "",
          conversationId: invite.conversationId ?? undefined,
          createdBy: session?.accountId ?? "0.0.0",
          createdAt: new Date().toISOString(),
          expiresAt: expired ? new Date(0).toISOString() : invite.expires,
        };
      } catch (cause) {
        if (isExpiredInviteError(cause)) return expiredInviteRecord(code);
        return lookupInvite(code);
      }
    },

    async redeemInvite(code) {
      const current = requireSession();
      const local = lookupInvite(code);
      if (local && isInviteExpired(local.expiresAt)) {
        return {
          status: "expired" as const,
          server: local.serverId ? getServer(local.serverId) : null,
          groupId: local.conversationId ?? null,
        };
      }
      if (apiSession) {
        try {
          const redeemed = await explicitApiClient(apiSession).invitesJoin(code);
          const groupId = redeemed.conversationId ?? local?.conversationId ?? null;
          if (groupId && redeemed.status !== "member") {
            const group = groups.get(groupId);
            if (group?.members.includes(current.accountId)) {
              return { status: "member" as const, server: null, groupId };
            }
          }
          if (redeemed.serverId && redeemed.status === "member") {
            await Promise.all([
              syncServerCommunities(lifecycle, current.accountId, apiSession, true).catch(() => {}),
              syncServerGroups(lifecycle, current.accountId, apiSession, true).catch(() => {}),
            ]);
          }
          return {
            status: redeemed.status,
            server: redeemed.serverId ? getServer(redeemed.serverId, current.accountId) : null,
            groupId,
          };
        } catch (cause) {
          if (isExpiredInviteError(cause)) {
            return { status: "expired", server: null, groupId: local?.conversationId ?? null };
          }
          if (!local?.conversationId) return { status: "unknown", server: null };
        }
      }
      if (local?.conversationId) {
        const redeemed = redeemGroupInviteRecord(code, current.accountId);
        const group = groups.get(local.conversationId);
        if (redeemed.status === "expired") {
          return { status: "expired", server: null, groupId: local.conversationId };
        }
        if (group?.members.includes(current.accountId)) {
          return { status: "member", server: null, groupId: local.conversationId };
        }
        if (group && group.owner === current.accountId) {
          return { status: "member", server: null, groupId: local.conversationId };
        }
        return { status: redeemed.status, server: null, groupId: local.conversationId };
      }
      return redeemInviteRecord(code, current.accountId);
    },

    disconnect() {
      closeDeviceChannel();
      disposeChatStateControl();
      lifecycle += 1;
      authInFlight = null;
      bindInFlight = null;
      pendingDeviceRegistration = null;
      deviceLinkRejected = null;
      deviceBindRequired = false;
      topicSync?.stop();
      topicSync = null;
      resetTyping();
      apiSession?.clear();
      session = null;
      engine = null;
      storedDevice = null;
      inboxTopic = null;
      activeDirectoryTopic = directoryTopic;
      watchedAccounts.clear();
      threads.clear();
      groups.clear();
      topicConversationIds.clear();
      topicHeadSeq.clear();
      clearReceiptsStore();
      threadActivity.clear();
      clearGroupSyncMemory();
      resetDirectoryState();
      pendingDmFlushes.clear();
      lastPendingDmSyncAt = 0;
      setPendingDmsAccount(null);
      setActiveServerAccount(null);
      purgeLegacyUnnamespacedKeys();
      emitGroups();
      emitEmptyThreadPeers();
      emitThreadActivity();
      emitFriendRequests(EMPTY_FRIEND_REQUESTS);
      notifyRealtime();
    },

    currentAccountId() {
      return session?.accountId ?? null;
    },

    detachAccount() {
      disposeChatStateControl();
      lifecycle += 1;
      authInFlight = null;
      bindInFlight = null;
      pendingDeviceRegistration = null;
      deviceLinkRejected = null;
      deviceBindRequired = false;
      topicSync?.stop();
      topicSync = null;
      resetTyping();
      apiSession?.detach();
      session = null;
      engine = null;
      storedDevice = null;
      inboxTopic = null;
      activeDirectoryTopic = directoryTopic;
      watchedAccounts.clear();
      threads.clear();
      groups.clear();
      topicConversationIds.clear();
      topicHeadSeq.clear();
      clearReceiptsStore();
      threadActivity.clear();
      clearGroupSyncMemory();
      resetDirectoryState();
      setActiveServerAccount(null);
      emitGroups();
      emitEmptyThreadPeers();
      emitThreadActivity();
      emitFriendRequests(EMPTY_FRIEND_REQUESTS);
      notifyRealtime();
    },

    async signOutAccount(accountId) {
      const isCurrent = session?.accountId === accountId;
      // Revoke this device on the server while its token and signing key are still present.
      await revokeDeviceOnSignOut(accountId).catch(() => {});
      apiSession?.clearAccount(accountId);
      paymentEpoch += 1;
      clearAccountLocalData(accountId);
      // Device secret + MLS state for this account only (namespaces "<account>:...").
      await clearAccountKeystore(accountId);
      // Pending-DM queue key lives in the "pending-dms:<account>" namespace.
      await clearAccountPendingDmKey(accountId);
      writeLocal("gram-local-device:" + accountId, null);
      pendingConversationCleanups.delete(accountId);
      explicitResetChoices.delete(accountId);
      pendingResetRevocations.delete(accountId);
      conversationResetGenerations.delete(accountId);
      if (isCurrent) {
        setPendingDmsAccount(null);
        disposeChatStateControl();
        lifecycle += 1;
        authInFlight = null;
        bindInFlight = null;
        pendingDeviceRegistration = null;
        deviceLinkRejected = null;
        deviceBindRequired = false;
        topicSync?.stop();
        topicSync = null;
        resetTyping();
        session = null;
        engine = null;
        storedDevice = null;
        inboxTopic = null;
        activeDirectoryTopic = directoryTopic;
        watchedAccounts.clear();
        threads.clear();
        groups.clear();
        topicConversationIds.clear();
        topicHeadSeq.clear();
      topicHeadSeq.clear();
        clearReceiptsStore();
        threadActivity.clear();
        clearGroupSyncMemory();
        resetDirectoryState();
        setActiveServerAccount(null);
        emitGroups();
        emitEmptyThreadPeers();
        emitThreadActivity();
        emitFriendRequests(EMPTY_FRIEND_REQUESTS);
        notifyRealtime();
      }
    },

    onRealtime(listener) {
      realtimeListeners.add(listener);
      return () => {
        realtimeListeners.delete(listener);
      };
    },

    onGroups(listener) {
      groupListeners.add(listener);
      return () => {
        groupListeners.delete(listener);
      };
    },

    cachedThreadBubbles() {
      const current = session;
      if (!current) return {};
      const cached = Object.fromEntries(
        Object.entries(readCachedBubbles(current.accountId)).map(([key, list]) => [
          key,
          dropClearedBubbles(current.accountId, key, list.filter((bubble) => !isGroupPhotoBody(bubble.text))),
        ]),
      );
      const self = dropClearedBubbles(
        current.accountId,
        current.accountId,
        readAccountJson<ChatBubble[]>(SELF_BUBBLE_KEY, current.accountId, []),
      );
      return self.length > 0 ? { ...cached, [current.accountId]: self } : { ...cached };
    },

    onThreadPeers(listener) {
      threadPeerListeners.add(listener);
      return () => {
        threadPeerListeners.delete(listener);
      };
    },

    onThreadActivity(listener) {
      threadActivityListeners.add(listener);
      return () => {
        threadActivityListeners.delete(listener);
      };
    },

    getThreadActivity() {
      return snapshotThreadActivity();
    },

    async refreshAll() {
      const current = session;
      if (!current) return;
      const epoch = lifecycle;
      const accountId = current.accountId;
      hydrateLocalGroups(accountId);
      if (apiSession) {
        // Passive: auth recovery for this refresh's own requests never prompts HashPack.
        await Promise.all([
          syncServerGroups(epoch, accountId, apiSession, false),
          syncServerCommunities(epoch, accountId, apiSession, false).catch(() => {}),
        ]);
        if (isStale(epoch, accountId)) return;
      }
      // Restore any group MLS state not in memory yet, concurrently (bounded).
      const cursors = readAccountJson<Record<string, number>>(CURSOR_KEY, accountId, {});
      const starts = readAccountJson<Record<string, string>>(THREAD_START_KEY, accountId, {});
      const missingGroups = [...groups.values()].filter(
        (group) => !threads.has(`group:${group.id}`),
      );
      await mapBounded(missingGroups, RESTORE_CONCURRENCY, async (group) => {
        const key = `group:${group.id}`;
        if (isStale(epoch, accountId) || threads.has(key)) return;
        const mls = await restoreThread(group.topicId);
        if (isStale(epoch, accountId) || threads.has(key)) return;
        threads.set(key, {
          topicId: group.topicId,
          mls,
          cursor: cursors[group.topicId] ?? 0,
          startedAt: starts[group.topicId] ?? nowConsensusTimestamp(),
        });
      });
      if (isStale(epoch, accountId)) return;
      const api = apiSession;
      if (api && !(deviceBindRequired && !api.tokens?.access)) {
        if (isStale(epoch, accountId) || apiSession !== api) return;
        await syncDirectory();
        if (isStale(epoch, accountId) || apiSession !== api) return;
        try {
          await pollInboxInternal(false);
        } catch (cause) {
          if (!(cause instanceof PassiveDeviceLinkRequired)) throw cause;
        }
        if (isStale(epoch, accountId) || apiSession !== api) return;
        try {
          await refreshFriendRequestsForEpoch(epoch, accountId, api, false);
        } catch {
          // Do not fail refreshAll if friend-requests endpoint is unavailable.
        }
        if (isStale(epoch, accountId) || apiSession !== api) return;
        topicSync?.update(watchedTopics());
      }
      if (isStale(epoch, accountId)) return;
      await maintainKeyPackages(epoch, accountId);
      await retryPendingGroupMembersInternal(epoch, accountId);
      await syncPendingDmsInternal(epoch, accountId, apiSession, true);
      if (isStale(epoch, accountId)) return;
      await syncChatStateInternal(false);
      if (isStale(epoch, accountId)) return;
      emitGroups();
      notifyRealtime();
    },
    syncThreadState(threadKey, patch) {
      return pushThreadState(threadKey, patch);
    },
    async syncClientSettings(patch) {
      const current = session;
      const api = apiSession;
      if (!current || !api?.tokens?.access) return;
      const epoch = lifecycle;
      const accountId = current.accountId;
      const control = getChatStateControl(api, epoch, accountId);
      try {
        const outgoing = { ...control.deferredSettings, ...patch };
        control.deferredSettings = {};
        if (chatStatePaused(control)) {
          control.deferredSettings = outgoing;
          return;
        }
        await chatStateCall(control, "clientSettingsUpdate", outgoing);
      } catch (cause) {
        // Keep the local setting; a later sync reconciles from the server.
        if (chatControlCurrent(control) && (statusOf(cause) === 401 || statusOf(cause) === 429)) {
          control.deferredSettings = { ...patch, ...control.deferredSettings };
        }
      }
      if (isStale(epoch, accountId) || apiSession !== api) return;
    },
    threadHeadSeq(threadKey) {
      return threadHeadSeq(threadKey);
    },
    syncChatState() {
      return syncChatStateInternal(false);
    },
    prepareClearChat(threadKey: string, visible: ChatBubble[] = []) {
      if (!session) return;
      const accountId = session.accountId;
      if (apiSession) getChatStateControl(apiSession, lifecycle, accountId);
      const existing = getPendingClear(accountId, threadKey);
      if (existing) return;
      setPendingClear(accountId, threadKey, {
        previous: readThreadPrefs(accountId)[threadKey]?.clearedUpToSeq,
        local: 0,
        messages: mergeChatBubbles(threadCachedMessages(accountId, threadKey), visible),
      });
    },
    getFriendRequests() {
      return friendRequestsState;
    },

    onFriendRequests(listener) {
      friendRequestListeners.add(listener);
      return () => {
        friendRequestListeners.delete(listener);
      };
    },

    async listFriendRequests() {
      return this.refreshFriendRequests();
    },

    async refreshFriendRequests(requestOptions) {
      const current = session;
      const api = apiSession;
      if (!current || !api) return EMPTY_FRIEND_REQUESTS;
      const epoch = lifecycle;
      return refreshFriendRequestsForEpoch(
        epoch,
        current.accountId,
        api,
        requestOptions?.interactiveDeviceLink !== false,
      );
    },

    async sendFriendRequest(account, introMessage) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      if (parsed.accountId === current.accountId) {
        throw new Error("You cannot send a friend request to your own wallet.");
      }
      const api = apiSession;
      if (!api) throw new Error(MISSING_API_NOTICE);
      const epoch = lifecycle;
      const trimmed = introMessage?.trim() ?? "";
      if (trimmed.length > FRIEND_REQUEST_INTRO_MAX) {
        throw new Error(`Intro message must be ${FRIEND_REQUEST_INTRO_MAX} characters or fewer.`);
      }
      const created = await explicitApiClient(api).friendRequestsCreate({
        toAccount: parsed.accountId,
        introMessage: trimmed ? trimmed : null,
      });
      if (!isStale(epoch, current.accountId) && apiSession === api) {
        try {
          await refreshFriendRequestsForEpoch(epoch, current.accountId, api);
        } catch {
          // Keep optimistic state if the follow-up list refresh fails.
          if (!isStale(epoch, current.accountId)) {
            const nextState: FriendRequestsListResponse =
              created.request.status === "accepted"
                ? {
                    incoming: friendRequestsState.incoming.filter(
                      (r) => r.id !== created.request.id,
                    ),
                    outgoing: friendRequestsState.outgoing.filter(
                      (r) => r.id !== created.request.id,
                    ),
                    friends: [
                      ...friendRequestsState.friends.filter((r) => r.id !== created.request.id),
                      created.request,
                    ],
                  }
                : {
                    ...friendRequestsState,
                    outgoing: [
                      ...friendRequestsState.outgoing.filter((r) => r.id !== created.request.id),
                      created.request,
                    ],
                  };
            emitFriendRequests(nextState);
          }
        }
      }
      return created;
    },

    async acceptFriendRequest(id) {
      const current = requireSession();
      const api = apiSession;
      if (!api) throw new Error(MISSING_API_NOTICE);
      const epoch = lifecycle;
      const accepted = await explicitApiClient(api).friendRequestsAccept(id);
      const peer = friendAccountFromRequest(current.accountId, accepted.request);
      if (isStale(epoch, current.accountId) || apiSession !== api) {
        return {
          ...accepted,
          peer,
          topicId: null,
          status: "",
        };
      }
      try {
        await refreshFriendRequestsForEpoch(epoch, current.accountId, api);
      } catch {
        if (!isStale(epoch, current.accountId)) {
          emitFriendRequests({
            incoming: friendRequestsState.incoming.filter((r) => r.id !== accepted.request.id),
            outgoing: friendRequestsState.outgoing.filter((r) => r.id !== accepted.request.id),
            friends: [
              ...friendRequestsState.friends.filter((r) => r.id !== accepted.request.id),
              accepted.request,
            ],
          });
        }
      }
      if (isStale(epoch, current.accountId)) {
        return { ...accepted, peer, topicId: null, status: "" };
      }
      let topicId: string | null = null;
      let status = "";
      try {
        const opened = await openPeerInternal(peer, true);
        topicId = opened.topicId;
        status = opened.status;
      } catch (cause) {
        status = cause instanceof Error ? cause.message : "Could not open encrypted DM.";
      }
      return {
        ...accepted,
        peer,
        topicId,
        status,
      };
    },

    async declineFriendRequest(id) {
      const current = requireSession();
      const api = apiSession;
      if (!api) throw new Error(MISSING_API_NOTICE);
      const epoch = lifecycle;
      const declined = await explicitApiClient(api).friendRequestsDecline(id);
      if (!isStale(epoch, current.accountId) && apiSession === api) {
        try {
          await refreshFriendRequestsForEpoch(epoch, current.accountId, api);
        } catch {
          if (!isStale(epoch, current.accountId)) {
            emitFriendRequests({
              incoming: friendRequestsState.incoming.filter((r) => r.id !== id),
              outgoing: friendRequestsState.outgoing.filter((r) => r.id !== id),
              friends: friendRequestsState.friends,
            });
          }
        }
      }
      return declined;
    },

    async removeFriend(account) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      try {
        unbookmarkFriend(current.accountId, parsed.accountId);
      } catch {
        // Local bookmark may not exist.
      }
      const api = apiSession;
      if (!api) return;
      const epoch = lifecycle;
      await explicitApiClient(api).friendsRemove(parsed.accountId);
      if (!isStale(epoch, current.accountId) && apiSession === api) {
        try {
          await refreshFriendRequestsForEpoch(epoch, current.accountId, api);
        } catch {
          if (!isStale(epoch, current.accountId)) {
            emitFriendRequests({
              ...friendRequestsState,
              friends: friendRequestsState.friends.filter(
                (r) => friendAccountFromRequest(current.accountId, r) !== parsed.accountId,
              ),
            });
          }
        }
      }
    },

    watchedTopics,
    isThreadOutOfSync(threadKey: string) {
      if (!session) return false;
      return outOfSyncThreads.has(`${session.accountId}:${threadKey}`);
    },

    async approvePending(serverId, account) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      const server = getServer(serverId, current.accountId);
      if (!server) throw new Error("That server was not found on this device.");
      if (!isServerAdmin(server, current.accountId)) {
        throw new Error("Only a server admin can approve a pending member.");
      }
      if (!server.pending.includes(parsed.accountId)) {
        throw new Error("That account is not waiting for approval.");
      }
      for (const channel of server.channels) {
        const group = groups.get(channel.groupId);
        if (!group) {
          throw new Error(
            `Channel #${channel.name} is missing its MLS group record on this device.`,
          );
        }
        await this.addGroupMembers(group.id, [parsed.accountId]);
      }
      const approved = approvePendingMember(serverId, parsed.accountId, current.accountId);
      return getServer(serverId, current.accountId) ?? approved;
    },
  };

  return service;

  async function ensureVerifiedMemberBinding(account: AccountId): Promise<void> {
    if (apiSession) {
      await ingestDirectory(account, await apiSession.client.directoryGet(account));
    } else {
      await syncDirectory();
    }
    const verified = activeBindingsForAccount(bindings, revoked, account);
    if (verified.length === 0) {
      throw new Error(
        `${account} has not published a verified Gram device binding yet. Ask them to connect on app.usegram.app.`,
      );
    }
  }

  /**
   * Apply one received group-photo part. Only the group owner (admin) may change the photo.
   * Returns a system notice bubble once a full photo (or removal) has been assembled.
   */
  function applyGroupPhotoPart(
    accountId: string,
    threadKey: string,
    sender: AccountId,
    body: string,
    consensusTimestamp: string,
  ): ChatBubble | null {
    if (!threadKey.startsWith("group:")) return null;
    const groupId = threadKey.slice("group:".length);
    const group = groups.get(groupId);
    if (!group || group.owner !== sender) return null;
    const part = parseGroupPhotoPart(body);
    if (!part) return null;
    const bufferKey = `${accountId}:${groupId}:${sender}:${part.id}`;
    const buffer = photoParts.get(bufferKey) ?? new Map<number, GroupPhotoPart>();
    buffer.set(part.index, part);
    photoParts.set(bufferKey, buffer);
    const photo = assembleGroupPhoto(buffer);
    if (photo === undefined) return null;
    photoParts.delete(bufferKey);
    const previous = readGroupSettings(accountId)[groupId]?.avatarDataUrl ?? null;
    if (previous === photo) return null;
    persistGroupSettings(accountId, groupId, { avatarDataUrl: photo });
    if (session?.accountId === accountId) emitGroups();
    const kind = photo === null ? "group-avatar-removed" : "group-avatar-updated";
    const text =
      photo === null ? `${sender} removed the group photo` : `${sender} updated the group photo`;
    return {
      id: `sys-photo-${part.id}`,
      from: sender,
      text,
      consensusTimestamp,
      systemEvent: { kind, actor: sender, text },
    };
  }

  async function collectPeerDevices(
    accounts: AccountId[],
    explicit = false,
    tolerateMissing = false,
  ): Promise<{
    devices: DeviceMaterial[];
    inboxes: string[];
    /** Accounts whose verified devices have no KeyPackage available yet. */
    missing: AccountId[];
  }> {
    const devices: DeviceMaterial[] = [];
    const inboxes: string[] = [];
    const missing: AccountId[] = [];
    const mls = requireEngine();
    for (const account of accounts) {
      const active = activeBindingsForAccount(bindings, revoked, account);
      if (active.length === 0) {
        throw new Error(
          `${account} has not published a verified Gram device binding yet. Ask them to connect on app.usegram.app.`,
        );
      }
      const accountDevices: DeviceMaterial[] = [];
      const accountInboxes: string[] = [];
      for (const binding of active) {
        const keyPackage = await findPeerKeyPackage(binding, explicit);
        if (!keyPackage) {
          // One device that never published a KeyPackage must not block the account's
          // other devices. Only an account with no usable KeyPackage at all is missing.
          if (tolerateMissing) continue;
          throw new Error(`${account} has a verified binding, but no KeyPackage is available yet.`);
        }
        accountInboxes.push(binding.inboxTopic);
        accountDevices.push(
          mls.importPeer({
            account: binding.account,
            deviceId: binding.deviceId,
            keyPackage,
          }),
        );
      }
      if (accountDevices.length === 0) {
        missing.push(account);
        continue;
      }
      devices.push(...accountDevices);
      inboxes.push(...accountInboxes);
    }
    return { devices, inboxes, missing };
  }

  /**
   * Add members to a group's MLS state. With allowPending, members whose verified devices
   * have no KeyPackage yet are stored as pending invites and added automatically later.
   */
  async function addGroupMembersInternal(
    groupId: string,
    members: string[],
    allowPending: boolean,
    expectedAccount?: string,
    automaticRetry = false,
  ): Promise<GroupRecord> {
    const current = requireSession();
    if (expectedAccount !== undefined && current.accountId !== expectedAccount) {
      throw new Error("Your Gram session changed.");
    }
    const epoch = lifecycle;
    const stale = () => isStale(epoch, current.accountId);
    const group = groups.get(groupId);
    if (!group) throw new Error("That group was not found on this device.");
    if (!isGroupAdmin(group, current.accountId))
      throw new Error("Only the group owner can add members.");
    const parsed = parseMemberAccounts(members, current.accountId);
    if (!parsed.ok) throw new Error(parsed.message);
    const adding = parsed.members.filter((account) => !group.members.includes(account));
    if (!canAddMembers(group.members.length, adding.length)) throw new Error(GROUP_CAP_MESSAGE);
    if (adding.length === 0) return group;
    if (!apiSession) throw new Error(MISSING_API_NOTICE);
    for (const member of adding) {
      const parsedMember = parseAccountId(member);
      if (!parsedMember.ok) throw new Error(parsedMember.message);
      watchedAccounts.add(parsedMember.accountId);
      await ensureVerifiedMemberBinding(parsedMember.accountId);
      if (stale()) throw new Error("Your Gram session changed while adding members.");
    }
    await syncDirectory();
    if (stale()) throw new Error("Your Gram session changed while adding members.");
    const peers = await collectPeerDevices(adding, true, allowPending);
    if (stale()) throw new Error("Your Gram session changed while adding members.");
    if (automaticRetry) {
      // Membership or pending invites may have changed while looking up devices.
      // Abort the automatic add if any invite is no longer outstanding.
      const latestGroup = groups.get(groupId);
      const stillPending = new Set<string>();
      if (latestGroup) {
        for (const item of [
          ...(serverPendingByGroup.get(groupId) ?? []),
          ...readPendingGroupMembers(current.accountId, groupId),
        ]) {
          if (!isRemovedPending(latestGroup, item)) stillPending.add(item.accountId);
        }
      }
      if (
        !latestGroup ||
        !isGroupAdmin(latestGroup, current.accountId) ||
        adding.some((account) => !stillPending.has(account) || latestGroup.members.includes(account))
      ) {
        throw new Error("Pending invite changed; skipping automatic add.");
      }
    }
    const ready = adding.filter((account) => !peers.missing.includes(account));
    if (ready.length > 0) {
      const thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) throw new Error("Open the group after messaging is ready.");
      const mls = requireEngine();
      const addOutcome = await submitOrderedCommit(
        current.accountId,
        `group:${groupId}`,
        true,
        stale,
        async (state) => {
          const present = devicesInState(state);
          const remainingDevices: DeviceMaterial[] = [];
          const remainingInboxes: string[] = [];
          for (let i = 0; i < peers.devices.length; i += 1) {
            const dev = peers.devices[i]!;
            if (present.has(`${dev.account}/${dev.deviceId}`)) continue;
            remainingDevices.push(dev);
            if (peers.inboxes[i]) remainingInboxes.push(peers.inboxes[i]!);
          }
          if (remainingDevices.length === 0) return null;
          const added = await mls.addMembers(state, remainingDevices);
          return {
            state: added.state,
            commitEnvelope: added.commitEnvelope,
            welcomePayload: frameWelcomeForTopic(thread.topicId, added.welcomeBytes, added.tree),
            inboxes: remainingInboxes,
          };
        },
      );
      if (addOutcome === "stale" || stale()) {
        throw new Error("Your Gram session changed while adding members.");
      }
      if (stale()) return groups.get(groupId) ?? group;
      const latest = groups.get(groupId) ?? group;
      latest.members = [...new Set([...latest.members, ...ready])];
      groups.set(latest.id, latest);
      const serverListBefore = serverPendingByGroup.get(groupId) ?? [];
      const localListBefore = readPendingGroupMembers(current.accountId, groupId);
      for (const account of ready) {
        const wasPending =
          serverListBefore.some((item) => item.accountId === account) ||
          localListBefore.some((item) => item.accountId === account);
        removePendingGroupMember(current.accountId, groupId, account);
        const curServer = serverPendingByGroup.get(groupId);
        if (curServer) {
          const nextServer = curServer.filter((item) => item.accountId !== account);
          if (nextServer.length > 0) serverPendingByGroup.set(groupId, nextServer);
          else serverPendingByGroup.delete(groupId);
        }
        if (wasPending && apiSession && isRemoteTopicId(latest.topicId)) {
          try {
            await explicitApiClient(apiSession).conversationsPendingComplete(latest.id, {
              account,
            });
          } catch {
            // If offline or already completed on another device, next sync/retry reconciles idempotently.
          }
        }
      }
      persistGroups(current.accountId);
      await persistThread(`group:${group.id}`, thread);
    }
    if (peers.missing.length > 0) {
      if (!allowPending) {
        throw new Error(
          `${peers.missing[0]} has a verified binding, but no KeyPackage is available yet.`,
        );
      }
      for (const account of peers.missing) {
        addPendingGroupMember(current.accountId, groupId, account, {
          localOnly: true,
          invitedBy: current.accountId,
        });
        if (apiSession && isRemoteTopicId(group.topicId)) {
          try {
            const res = await explicitApiClient(apiSession).conversationsPendingAdd(group.id, {
              account,
            });
            if (!stale()) {
              markPendingGroupMemberSynced(
                current.accountId,
                groupId,
                account,
                res.invitedBy,
                res.createdAt,
              );
              const cur = serverPendingByGroup.get(groupId) ?? [];
              if (!cur.some((item) => item.accountId === account)) {
                serverPendingByGroup.set(groupId, [
                  ...cur,
                  { accountId: account, invitedAt: res.createdAt, invitedBy: res.invitedBy },
                ]);
              }
            }
          } catch (cause) {
            if (cause instanceof ApiError && cause.status === 409) {
              removePendingGroupMember(current.accountId, groupId, account);
            }
            // Offline/network error keeps localOnly: true as offline fallback.
          }
        }
      }
      if (!stale()) emitGroups();
    }
    return groups.get(groupId) ?? group;
  }

  async function retryPendingGroupMembersInternal(epoch: number, accountId: string): Promise<void> {
    if (pendingRetryInFlight) return pendingRetryInFlight;
    const run = (async () => {
      if (!apiSession?.tokens?.access || !engine) return;
      const api = apiSession;
      const hasRemotePending = [
        ...new Set([
          ...serverPendingByGroup.keys(),
          ...Object.keys(readAllPendingGroupMembers(accountId)),
        ]),
      ].some((id) => {
        const group = groups.get(id);
        return Boolean(group && isGroupAdmin(group, accountId) && isRemoteTopicId(group.topicId));
      });
      if (hasRemotePending) {
        // Refresh first so an invite cleared by a removal elsewhere is never retried.
        // If the refresh fails, skip automatic remote retries until the next poll.
        let refreshed = false;
        try {
          refreshed = await syncServerGroupsWithResult(epoch, accountId, api);
        } catch {
          refreshed = false;
        }
        if (isStale(epoch, accountId) || apiSession !== api) return;
        if (!refreshed) return;
      }
      const localPending = readAllPendingGroupMembers(accountId);
      const groupIds = new Set<string>([
        ...serverPendingByGroup.keys(),
        ...Object.keys(localPending),
      ]);
      for (const groupId of groupIds) {
        if (isStale(epoch, accountId)) return;
        const group = groups.get(groupId);
        if (!group || !isGroupAdmin(group, accountId)) continue;
        const combined = new Map<string, PendingGroupMember>();
        const authoritative = serverPendingKnownGroups.has(groupId);
        for (const item of serverPendingByGroup.get(groupId) ?? []) {
          combined.set(item.accountId, item);
        }
        for (const item of localPending[groupId] ?? []) {
          if (combined.has(item.accountId)) continue;
          if (authoritative && !item.localOnly) {
            // The latest server list no longer has this synced invite.
            removePendingGroupMember(accountId, groupId, item.accountId);
            continue;
          }
          combined.set(item.accountId, item);
        }
        const todo: string[] = [];
        for (const item of combined.values()) {
          const key = `${groupId}:${item.accountId}`;
          if (isRemovedPending(group, item)) {
            removePendingGroupMember(accountId, groupId, item.accountId);
            dropServerPending(groupId, item.accountId);
            continue;
          }
          if (completingPendingKeys.has(key)) continue;
          if (group.members.includes(item.accountId as AccountId)) {
            removePendingGroupMember(accountId, groupId, item.accountId);
            const inServer = (serverPendingByGroup.get(groupId) ?? []).some(
              (entry) => entry.accountId === item.accountId,
            );
            if (inServer && apiSession && isRemoteTopicId(group.topicId)) {
              completingPendingKeys.add(key);
              try {
                await explicitApiClient(apiSession).conversationsPendingComplete(group.id, {
                  account: item.accountId,
                });
                if (isStale(epoch, accountId)) return;
                dropServerPending(groupId, item.accountId);
              } catch {
                // Retry on next poll.
              } finally {
                completingPendingKeys.delete(key);
              }
            }
            continue;
          }
          // Upload an offline invite before adding the member, so the server decides
          // whether it is still valid and completion can grant ACL access.
          if (item.localOnly && isRemoteTopicId(group.topicId)) {
            try {
              const res = await explicitApiClient(api).conversationsPendingAdd(group.id, {
                account: item.accountId,
              });
              if (isStale(epoch, accountId)) return;
              markPendingGroupMemberSynced(accountId, groupId, item.accountId, res.invitedBy, res.createdAt);
              const cur = serverPendingByGroup.get(groupId) ?? [];
              if (!cur.some((entry) => entry.accountId === item.accountId)) {
                serverPendingByGroup.set(groupId, [
                  ...cur,
                  { accountId: item.accountId, invitedAt: res.createdAt, invitedBy: res.invitedBy },
                ]);
              }
            } catch (cause) {
              if (
                cause instanceof ApiError &&
                (cause.status === 409 || cause.status === 400 || cause.status === 403)
              ) {
                removePendingGroupMember(accountId, groupId, item.accountId);
              }
              continue;
            }
          }
          todo.push(item.accountId);
        }
        if (todo.length === 0) continue;
        if (!threads.get("group:" + groupId)?.mls) continue;
        for (const acct of todo) completingPendingKeys.add(groupId + ":" + acct);
        try {
          await addGroupMembersInternal(groupId, todo, true, accountId, true);
        } catch {
          // Still waiting (no KeyPackage, offline, or not ready): try again on the next poll.
        } finally {
          for (const acct of todo) completingPendingKeys.delete(groupId + ":" + acct);
        }
      }
    })().finally(() => {
      pendingRetryInFlight = null;
    });
    pendingRetryInFlight = run;
    return run;
  }
}

function isExpiredInviteError(cause: unknown): boolean {
  return cause instanceof ApiError && (cause.status === 410 || cause.code === "INVITE_EXPIRED");
}

function isNetworkOrOfflineError(cause: unknown): boolean {
  if (cause instanceof ApiError) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (cause instanceof TypeError) return true;
  return (
    cause instanceof Error && /failed to fetch|network|offline|load failed/i.test(cause.message)
  );
}

function expiredInviteRecord(code: string): InviteRecord {
  const local = lookupInvite(code);
  return {
    code,
    serverId: local?.serverId ?? "",
    conversationId: local?.conversationId,
    createdBy: local?.createdBy ?? "0.0.0",
    createdAt: local?.createdAt ?? new Date(0).toISOString(),
    expiresAt: new Date(0).toISOString(),
  };
}

function readWelcomeTopic(body: Uint8Array): string | null {
  if (body.length < 2) return null;
  const len = body[0];
  if (len === undefined || body.length < 1 + len) return null;
  const topic = new TextDecoder().decode(body.subarray(1, 1 + len));
  return parseAccountId(topic).ok ? topic : null;
}
