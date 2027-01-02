import type {
  ChatStateResponse,
  ChatThreadState,
  ChatThreadStatePatch,
  ClientSettings,
} from "./chat-state.js";
import type {
  HistoryBackupChunkRef,
  HistoryBackupDeviceWrapKeysResponse,
  HistoryBackupGetChunkResponse,
  HistoryBackupGetWrapperResponse,
  HistoryBackupListChunksResponse,
  HistoryBackupListWrappersResponse,
  HistoryBackupMetadata,
  HistoryBackupPutChunkRequest,
  HistoryBackupPutMetadataRequest,
} from "./history-backup.js";
import {
  ChatStateResponseSchema,
  ChatThreadStateSchema,
  ClientSettingsSchema,
} from "./chat-state.js";
import {
  HistoryBackupChunkRefSchema,
  HistoryBackupDeviceWrapKeysResponseSchema,
  HistoryBackupGetChunkResponseSchema,
  HistoryBackupGetWrapperResponseSchema,
  HistoryBackupListChunksResponseSchema,
  HistoryBackupListWrappersResponseSchema,
  HistoryBackupMetadataSchema,
  HistoryBackupWrapperRefSchema,
} from "./history-backup.js";
import type { ErrorBody } from "./errors.js";
import { ErrorBodySchema } from "./errors.js";
import type {
  AuthChallengeRequest,
  AuthChallengeResponse,
  AuthLogoutResponse,
  AuthRefreshResponse,
  AuthTokenRequest,
  AuthTokenResponse,
} from "./auth.js";
import type {
  WalletSigninChallengeRequest,
  WalletSigninChallengeResponse,
  WalletSigninVerifyRequest,
  WalletSigninVerifyResponse,
} from "./wallet-signin.js";
import {
  WalletSigninChallengeResponseSchema,
  WalletSigninVerifyResponseSchema,
} from "./wallet-signin.js";
import {
  AuthChallengeResponseSchema,
  AuthLogoutResponseSchema,
  AuthRefreshResponseSchema,
  AuthTokenResponseSchema,
} from "./auth.js";
import type {
  BlobsCreateRequest,
  BlobsCreateResponse,
  BlobsPresignDownloadResponse,
} from "./blobs.js";
import { BlobsCreateResponseSchema, BlobsPresignDownloadResponseSchema } from "./blobs.js";
import type {
  ConversationAvatarResponse,
  ConversationPendingAddRequest,
  ConversationPendingAddResponse,
  ConversationPendingCompleteRequest,
  ConversationPendingCompleteResponse,
  ConversationPendingRemoveResponse,
  ConversationUpdateRequest,
  ConversationUpdateResponse,
  ConversationsAclRequest,
  ConversationsListResponse,
  DmsCreateRequest,
  DmsCreateResponse,
  GroupsCreateRequest,
  GroupsCreateResponse,
  TopicsCreateRequest,
  TopicsCreateResponse,
  TopicsMessagesGetResponse,
  TopicsMessagesPostRequest,
  TopicsMessagesPostResponse,
} from "./conversations.js";
import {
  ConversationAvatarResponseSchema,
  ConversationPendingAddResponseSchema,
  ConversationPendingCompleteResponseSchema,
  ConversationReceiptAckResponseSchema,
  ConversationReceiptsListResponseSchema,
  ReadReceiptsSettingsSchema,
  type ReadReceiptsSettings,
  TypingIndicatorsSettingsSchema,
  type TypingIndicatorsSettings,
  type ConversationReceiptAckRequest,
  type ConversationReceiptAckResponse,
  type ConversationReceiptsListResponse,
  ConversationPendingRemoveResponseSchema,
  ConversationUpdateResponseSchema,
  ConversationsListResponseSchema,
  DmsCreateResponseSchema,
  GroupsCreateResponseSchema,
  TopicsCreateResponseSchema,
  TopicsMessagesGetResponseSchema,
  TopicsMessagesPostResponseSchema,
} from "./conversations.js";
import type {
  DevicesLabelRequest,
  DevicesListResponse,
  DevicesPrepareRequest,
  DevicesPrepareResponse,
  DevicesRegisterRequest,
  DevicesRegisterResponse,
  DevicesRevokeRequest,
  DevicesRevokeResponse,
  DirectoryBatchResponse,
  DirectoryResponse,
  DirectorySubmitRequest,
} from "./devices.js";
import {
  DevicesListResponseSchema,
  DevicesPrepareResponseSchema,
  DevicesRegisterResponseSchema,
  DevicesRevokeResponseSchema,
  DirectoryBatchResponseSchema,
  DirectoryResponseSchema,
} from "./devices.js";
import type {
  KeyPackagesClaimBatchRequest,
  KeyPackagesClaimBatchResponse,
  KeyPackagesClaimRequest,
  KeyPackagesClaimResponse,
  KeyPackagesCountResponse,
  KeyPackagesPutRequest,
  KeyPackagesPutResponse,
} from "./keypackages.js";
import {
  KeyPackagesClaimBatchResponseSchema,
  KeyPackagesClaimResponseSchema,
  KeyPackagesCountResponseSchema,
  KeyPackagesPutResponseSchema,
} from "./keypackages.js";
import type { PushSubscribeRequest, PushSubscribeResponse } from "./push.js";
import { PushSubscribeResponseSchema } from "./push.js";
import type {
  InviteGetResponse,
  InvitesCreateRequest,
  InvitesRedeemResponse,
  Server,
  ServerAvatarResponse,
  ServerGroupCreateRequest,
  ServerGroupCreateResponse,
  ServerGroupJoinResponse,
  ServerInvitesListResponse,
  ServersChannelCreateRequest,
  ServersCreateRequest,
  ServersInviteResponse,
  ServerInviteCreateRequest,
  ServersListResponse,
  ServersPendingResponse,
  ServersRoleRequest,
  ServersUpdateRequest,
} from "./servers.js";
import {
  InviteGetResponseSchema,
  InvitesRedeemResponseSchema,
  ServerAvatarResponseSchema,
  ServerGroupCreateResponseSchema,
  ServerGroupJoinResponseSchema,
  ServerInvitesListResponseSchema,
  ServerSchema,
  ServersChannelCreateResponseSchema,
  ServersInviteResponseSchema,
  ServersListResponseSchema,
  ServersPendingResponseSchema,
} from "./servers.js";
import { WsTicketResponseSchema } from "./ws.js";
import type {
  FriendRequestsAcceptResponse,
  FriendRequestsCreateRequest,
  FriendRequestsCreateResponse,
  FriendRequestsDeclineResponse,
  FriendRequestsListResponse,
  FriendsRemoveResponse,
} from "./friends.js";
import {
  PendingDmDismissResponseSchema,
  PendingDmFlushedResponseSchema,
  PendingDmUpsertResponseSchema,
  PendingDmsListResponseSchema,
  type PendingDmDismissResponse,
  type PendingDmFlushedResponse,
  type PendingDmUpsertRequest,
  type PendingDmUpsertResponse,
  type PendingDmsListResponse,
} from "./pending-dms.js";
import {
  FriendRequestsAcceptResponseSchema,
  FriendRequestsCreateResponseSchema,
  FriendRequestsDeclineResponseSchema,
  FriendRequestsListResponseSchema,
  FriendsRemoveResponseSchema,
} from "./friends.js";
import type {
  ExploreServersQuery,
  ExploreServersResponse,
  ExploreWalletLookupResponse,
  ExploreWalletsQuery,
  ExploreWalletsResponse,
} from "./explore.js";
import {
  ExploreServersResponseSchema,
  ExploreWalletLookupResponseSchema,
  ExploreWalletsResponseSchema,
} from "./explore.js";
import type { z } from "zod";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: ErrorBody | null;

  constructor(status: number, code: string, message: string, body: ErrorBody | null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  getAccessToken?: () => string | undefined | Promise<string | undefined>;
  getRefreshToken?: () => string | undefined | Promise<string | undefined>;
  fetch?: typeof fetch;
  /** Abort the request, including the response body, after this many milliseconds. */
  timeoutMs?: number;
}

export interface ApiClient {
  authChallenge(body: AuthChallengeRequest): Promise<AuthChallengeResponse>;
  authToken(body: AuthTokenRequest): Promise<AuthTokenResponse>;
  authRefresh(): Promise<AuthRefreshResponse>;
  authLogout(): Promise<AuthLogoutResponse>;
  walletSigninChallenge(body: WalletSigninChallengeRequest): Promise<WalletSigninChallengeResponse>;
  walletSigninVerify(body: WalletSigninVerifyRequest): Promise<WalletSigninVerifyResponse>;
  devicesPrepare(body: DevicesPrepareRequest): Promise<DevicesPrepareResponse>;
  devicesRegister(body: DevicesRegisterRequest): Promise<DevicesRegisterResponse>;
  devicesRevoke(body: DevicesRevokeRequest): Promise<DevicesRevokeResponse>;
  devicesList(): Promise<DevicesListResponse>;
  devicesLabel(deviceId: string, body: DevicesLabelRequest): Promise<void>;
  directoryGet(account: string): Promise<DirectoryResponse>;
  directoryBatch(accounts: string[]): Promise<DirectoryBatchResponse>;
  directorySubmit(body: DirectorySubmitRequest): Promise<DevicesRegisterResponse | { sequence: number }>;
  keypackagesPut(body: KeyPackagesPutRequest): Promise<KeyPackagesPutResponse>;
  keypackagesClaim(body: KeyPackagesClaimRequest): Promise<KeyPackagesClaimResponse>;
  keypackagesClaimBatch(body: KeyPackagesClaimBatchRequest): Promise<KeyPackagesClaimBatchResponse>;
  keypackagesCount(): Promise<KeyPackagesCountResponse>;
  topicsCreate(body?: TopicsCreateRequest): Promise<TopicsCreateResponse>;
  dmsCreate(body: DmsCreateRequest): Promise<DmsCreateResponse>;
  groupsCreate(body: GroupsCreateRequest): Promise<GroupsCreateResponse>;
  conversationsAcl(id: string, body: ConversationsAclRequest): Promise<void>;
  conversationsUpdate(
    id: string,
    body: ConversationUpdateRequest,
  ): Promise<ConversationUpdateResponse>;
  conversationsPendingAdd(
    id: string,
    body: ConversationPendingAddRequest,
  ): Promise<ConversationPendingAddResponse>;
  conversationsPendingRemove(
    id: string,
    account: string,
  ): Promise<ConversationPendingRemoveResponse>;
  conversationsPendingComplete(
    id: string,
    body: ConversationPendingCompleteRequest,
  ): Promise<ConversationPendingCompleteResponse>;
  conversationsList(): Promise<ConversationsListResponse>;
  conversationsReceiptsGet(id: string): Promise<ConversationReceiptsListResponse>;
  readReceiptsSettingsGet(): Promise<ReadReceiptsSettings>;
  readReceiptsSettingsUpdate(body: ReadReceiptsSettings): Promise<ReadReceiptsSettings>;
  typingIndicatorsSettingsGet(): Promise<TypingIndicatorsSettings>;
  typingIndicatorsSettingsUpdate(
    body: TypingIndicatorsSettings,
  ): Promise<TypingIndicatorsSettings>;
  chatStateGet(): Promise<ChatStateResponse>;
  chatStateThreadUpdate(threadKey: string, body: ChatThreadStatePatch): Promise<ChatThreadState>;
  clientSettingsUpdate(body: ClientSettings): Promise<ClientSettings>;
  historyBackupGet(): Promise<HistoryBackupMetadata>;
  historyBackupPut(body: HistoryBackupPutMetadataRequest): Promise<HistoryBackupMetadata>;
  historyBackupDelete(): Promise<void>;
  historyBackupPutChunk(body: HistoryBackupPutChunkRequest): Promise<HistoryBackupChunkRef>;
  historyBackupListChunks(): Promise<HistoryBackupListChunksResponse>;
  historyBackupGetChunk(chunkId: string): Promise<HistoryBackupGetChunkResponse>;
  historyBackupDeleteChunk(chunkId: string): Promise<void>;
  historyBackupPutWrapper(
    slot: string,
    body: { ciphertext: string; sha256: string; appendChunkIds?: string[] },
    options?: { ifMatch?: string; ifNoneMatch?: string },
  ): Promise<{
    wrapperId: string;
    slot: string;
    seq: number;
    size: number;
    revision: number;
    createdAt: string;
  }>;
  historyBackupListWrappers(): Promise<HistoryBackupListWrappersResponse>;
  historyBackupGetWrapper(wrapperId: string): Promise<HistoryBackupGetWrapperResponse>;
  historyBackupDeleteWrapper(slot: string): Promise<void>;
  historyBackupPutWrapKey(body: { wrapPk: string; wrapSig: string; keyId: string }): Promise<void>;
  historyBackupListWrapKeys(): Promise<HistoryBackupDeviceWrapKeysResponse>;
  conversationsReceiptsAck(
    id: string,
    body: ConversationReceiptAckRequest,
  ): Promise<ConversationReceiptAckResponse>;
  /**
   * Fetch a conversation avatar. With an ETag in options.ifNoneMatch, resolves to
   * null when the server answers 304 Not Modified.
   */
  conversationsAvatar(
    id: string,
  ): Promise<ConversationAvatarResponse>;
  conversationsAvatar(
    id: string,
    options: { ifNoneMatch?: string },
  ): Promise<ConversationAvatarResponse | null>;
  topicsMessagesPost(
    topicId: string,
    body: TopicsMessagesPostRequest,
    idempotencyKey: string,
  ): Promise<TopicsMessagesPostResponse>;
  topicsMessagesGet(
    topicId: string,
    query?: { after?: number; limit?: number },
  ): Promise<TopicsMessagesGetResponse>;
  blobsCreate(body: BlobsCreateRequest): Promise<BlobsCreateResponse>;
  blobsPresignUpload(body: BlobsCreateRequest): Promise<BlobsCreateResponse>;
  blobsPresignDownload(blobId: string): Promise<BlobsPresignDownloadResponse>;
  blobsGetUrl(blobId: string): string;
  pushSubscribe(body: PushSubscribeRequest): Promise<PushSubscribeResponse>;
  pushUnsubscribe(id: string): Promise<void>;
  serversList(): Promise<ServersListResponse>;
  serversCreate(body: ServersCreateRequest): Promise<Server>;
  serversGet(id: string): Promise<Server>;
  serversUpdate(id: string, body: ServersUpdateRequest): Promise<Server>;
  serversDelete(id: string): Promise<void>;
  serversLeave(id: string): Promise<void>;
  serversRemoveMember(id: string, account: string): Promise<void>;
  serversAvatar(id: string): Promise<ServerAvatarResponse>;
  serversAvatar(
    id: string,
    options: { ifNoneMatch?: string },
  ): Promise<ServerAvatarResponse | null>;
  serversGroupCreate(
    id: string,
    body: ServerGroupCreateRequest,
  ): Promise<ServerGroupCreateResponse>;
  serversGroupAttach(id: string, conversationId: string): Promise<void>;
  serversGroupDetach(id: string, conversationId: string): Promise<void>;
  serversGroupJoin(id: string, conversationId: string): Promise<ServerGroupJoinResponse>;
  serversInvitesList(id: string): Promise<ServerInvitesListResponse>;
  serversChannelCreate(
    id: string,
    body: ServersChannelCreateRequest,
  ): Promise<z.infer<typeof ServersChannelCreateResponseSchema>>;
  serversInvite(id: string, body?: ServerInviteCreateRequest): Promise<ServersInviteResponse>;
  serversInviteRevoke(id: string, code: string): Promise<void>;
  invitesCreate(body: InvitesCreateRequest): Promise<ServersInviteResponse>;
  invitesGet(code: string): Promise<InviteGetResponse>;
  invitesJoin(code: string): Promise<InvitesRedeemResponse>;
  invitesRedeem(code: string): Promise<InvitesRedeemResponse>;
  serversSetRole(id: string, account: string, body: ServersRoleRequest): Promise<void>;
  serversPending(id: string): Promise<ServersPendingResponse>;
  wsTicket(): Promise<{ ticket: string; expires: string }>;
  wsUrl(ticket: string): string;
  exploreWallets(query?: Partial<ExploreWalletsQuery>): Promise<ExploreWalletsResponse>;
  exploreWallet(accountOrHandle: string): Promise<ExploreWalletLookupResponse>;
  exploreServers(query?: Partial<ExploreServersQuery>): Promise<ExploreServersResponse>;
  friendRequestsCreate(body: FriendRequestsCreateRequest): Promise<FriendRequestsCreateResponse>;
  friendRequestsList(): Promise<FriendRequestsListResponse>;
  friendRequestsAccept(id: string): Promise<FriendRequestsAcceptResponse>;
  friendRequestsDecline(id: string): Promise<FriendRequestsDeclineResponse>;
  friendsRemove(account: string): Promise<FriendsRemoveResponse>;
  pendingDmsUpsert(body: PendingDmUpsertRequest): Promise<PendingDmUpsertResponse>;
  pendingDmsList(): Promise<PendingDmsListResponse>;
  pendingDmsFlushed(id: string): Promise<PendingDmFlushedResponse>;
  pendingDmsDismissIncoming(sender: string): Promise<PendingDmDismissResponse>;
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, "")}${path}`;
}

async function readError(response: Response): Promise<ApiError> {
  let body: ErrorBody | null = null;
  try {
    const json: unknown = await response.json();
    const parsed = ErrorBodySchema.safeParse(json);
    if (parsed.success) body = parsed.data;
  } catch {
    body = null;
  }
  const code = body?.error.code ?? "INVALID_REQUEST";
  const message = body?.error.message ?? `request failed with status ${response.status}`;
  return new ApiError(response.status, code, message, body);
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const fetchImpl = options.fetch ?? fetch;

  async function request<T>(
    method: string,
    path: string,
    init: {
      body?: unknown;
      auth?: "access" | "refresh" | "none";
      headers?: Record<string, string>;
      schema?: z.ZodType<T>;
      expectEmpty?: boolean;
      notModifiedValue?: T;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json", ...init.headers };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    const auth = init.auth ?? "access";
    if (auth === "access") {
      const token = await options.getAccessToken?.();
      if (token) headers.authorization = `Bearer ${token}`;
    } else if (auth === "refresh") {
      const token = await options.getRefreshToken?.();
      if (token) headers.authorization = `Bearer ${token}`;
    }
    const timeoutMs = options.timeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(joinUrl(options.baseUrl, path), {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: controller.signal,
      });
    } catch (cause) {
      clearTimeout(timer);
      throw cause;
    }
    if (response.status === 304 && init.notModifiedValue !== undefined) {
      clearTimeout(timer);
      return init.notModifiedValue;
    }
    if (!response.ok) {
      try {
        throw await readError(response);
      } finally {
        clearTimeout(timer);
      }
    }
    if (init.expectEmpty || response.status === 204 || response.status === 302) {
      clearTimeout(timer);
      return undefined as T;
    }
    let json: unknown;
    try {
      json = await response.json();
    } finally {
      clearTimeout(timer);
    }
    if (!init.schema) return json as T;
    return init.schema.parse(json);
  }

  return {
    authChallenge: (body) =>
      request("POST", "/v1/auth/challenge", {
        body,
        auth: "none",
        schema: AuthChallengeResponseSchema,
      }),
    authToken: (body) =>
      request("POST", "/v1/auth/token", { body, auth: "none", schema: AuthTokenResponseSchema }),
    walletSigninChallenge: (body) =>
      request("POST", "/v1/auth/wallet/challenge", {
        body,
        auth: "none",
        schema: WalletSigninChallengeResponseSchema,
      }),
    walletSigninVerify: (body) =>
      request("POST", "/v1/auth/wallet/verify", {
        body,
        auth: "none",
        schema: WalletSigninVerifyResponseSchema,
      }),
    authRefresh: () =>
      request("POST", "/v1/auth/refresh", { auth: "refresh", schema: AuthRefreshResponseSchema }),
    authLogout: () =>
      request("POST", "/v1/auth/logout", { auth: "refresh", schema: AuthLogoutResponseSchema }),
    devicesPrepare: (body) =>
      request("POST", "/v1/devices/prepare", {
        body,
        auth: "none",
        schema: DevicesPrepareResponseSchema,
      }),
    devicesRegister: (body) =>
      request("POST", "/v1/devices/register", {
        body,
        auth: "none",
        schema: DevicesRegisterResponseSchema,
      }),
    devicesRevoke: (body) =>
      request("POST", "/v1/devices/revoke", { body, schema: DevicesRevokeResponseSchema }),
    devicesList: () => request("GET", "/v1/devices", { schema: DevicesListResponseSchema }),
    devicesLabel: (deviceId, body) =>
      request("PUT", `/v1/devices/${encodeURIComponent(deviceId)}/label`, {
        body,
        expectEmpty: true,
      }),
    directoryGet: (account) =>
      request("GET", `/v1/directory/${encodeURIComponent(account)}`, {
        auth: "none",
        schema: DirectoryResponseSchema,
      }),
    directoryBatch: (accounts) =>
      request("GET", `/v1/directory?accounts=${encodeURIComponent(accounts.join(","))}`, {
        auth: "none",
        schema: DirectoryBatchResponseSchema,
      }),
    directorySubmit: (body) =>
      request("POST", "/v1/directory/submit", {
        body,
        schema: DevicesRegisterResponseSchema.or(DevicesRevokeResponseSchema),
      }),
    keypackagesPut: (body) =>
      request("PUT", "/v1/keypackages", { body, schema: KeyPackagesPutResponseSchema }),
    keypackagesClaim: (body) =>
      request("POST", "/v1/keypackages/claim", { body, schema: KeyPackagesClaimResponseSchema }),
    keypackagesClaimBatch: (body) =>
      request("POST", "/v1/keypackages/claim-batch", {
        body,
        schema: KeyPackagesClaimBatchResponseSchema,
      }),
    keypackagesCount: () =>
      request("GET", "/v1/keypackages/count", { schema: KeyPackagesCountResponseSchema }),
    topicsCreate: (body) =>
      request("POST", "/v1/topics", { body: body ?? {}, schema: TopicsCreateResponseSchema }),
    dmsCreate: (body) => request("POST", "/v1/dms", { body, schema: DmsCreateResponseSchema }),
    groupsCreate: (body) =>
      request("POST", "/v1/groups", { body, schema: GroupsCreateResponseSchema }),
    conversationsList: () =>
      request("GET", "/v1/conversations", { schema: ConversationsListResponseSchema }),
    typingIndicatorsSettingsGet: () =>
      request("GET", "/v1/me/settings/typing-indicators", {
        schema: TypingIndicatorsSettingsSchema,
      }),
    typingIndicatorsSettingsUpdate: (body) =>
      request("PATCH", "/v1/me/settings/typing-indicators", {
        body,
        schema: TypingIndicatorsSettingsSchema,
      }),
    readReceiptsSettingsGet: () =>
      request("GET", "/v1/me/settings/read-receipts", { schema: ReadReceiptsSettingsSchema }),
    readReceiptsSettingsUpdate: (body) =>
      request("PATCH", "/v1/me/settings/read-receipts", {
        body,
        schema: ReadReceiptsSettingsSchema,
      }),
    chatStateGet: () => request("GET", "/v1/me/chat-state", { schema: ChatStateResponseSchema }),
    chatStateThreadUpdate: (threadKey, body) =>
      request("PATCH", "/v1/me/chat-state/threads/" + encodeURIComponent(threadKey), {
        body,
        schema: ChatThreadStateSchema,
      }),
    clientSettingsUpdate: (body) =>
      request("PATCH", "/v1/me/settings", { body, schema: ClientSettingsSchema }),
    historyBackupGet: () =>
      request("GET", "/v1/me/history-backup", { schema: HistoryBackupMetadataSchema }),
    historyBackupPut: (body) =>
      request("PUT", "/v1/me/history-backup", { body, schema: HistoryBackupMetadataSchema }),
    historyBackupDelete: () =>
      request("DELETE", "/v1/me/history-backup", { expectEmpty: true }),
    historyBackupPutChunk: (body) =>
      request("PUT", "/v1/me/history-backup/chunks", {
        body,
        schema: HistoryBackupChunkRefSchema,
      }),
    historyBackupListChunks: () =>
      request("GET", "/v1/me/history-backup/chunks", {
        schema: HistoryBackupListChunksResponseSchema,
      }),
    historyBackupGetChunk: (chunkId) =>
      request("GET", `/v1/me/history-backup/chunks/${encodeURIComponent(chunkId)}`, {
        schema: HistoryBackupGetChunkResponseSchema,
      }),
    historyBackupDeleteChunk: (chunkId) =>
      request("DELETE", `/v1/me/history-backup/chunks/${encodeURIComponent(chunkId)}`, {
        expectEmpty: true,
      }),
    historyBackupPutWrapper: (slot, body, options) =>
      request("PUT", `/v1/me/history-backup/wrappers/${encodeURIComponent(slot)}`, {
        body,
        schema: HistoryBackupWrapperRefSchema,
        headers: {
          ...(options?.ifMatch ? { "if-match": options.ifMatch } : {}),
          ...(options?.ifNoneMatch ? { "if-none-match": options.ifNoneMatch } : {}),
        },
      }),
    historyBackupListWrappers: () =>
      request("GET", "/v1/me/history-backup/wrappers", {
        schema: HistoryBackupListWrappersResponseSchema,
      }),
    historyBackupGetWrapper: (wrapperId) =>
      request("GET", `/v1/me/history-backup/wrappers/${encodeURIComponent(wrapperId)}`, {
        schema: HistoryBackupGetWrapperResponseSchema,
      }),
    historyBackupDeleteWrapper: (slot) =>
      request("DELETE", `/v1/me/history-backup/wrappers/${encodeURIComponent(slot)}`, {
        expectEmpty: true,
      }),
    historyBackupPutWrapKey: (body) =>
      request("PUT", "/v1/me/history-backup/wrap-key", { body, expectEmpty: true }),
    historyBackupListWrapKeys: () =>
      request("GET", "/v1/me/history-backup/wrap-keys", {
        schema: HistoryBackupDeviceWrapKeysResponseSchema,
      }),
    conversationsReceiptsGet: (id) =>
      request("GET", `/v1/conversations/${encodeURIComponent(id)}/receipts`, {
        schema: ConversationReceiptsListResponseSchema,
      }),
    conversationsReceiptsAck: (id, body) =>
      request("POST", `/v1/conversations/${encodeURIComponent(id)}/receipts`, {
        body,
        schema: ConversationReceiptAckResponseSchema,
      }),
    conversationsAvatar: ((id: string, options?: { ifNoneMatch?: string }) =>
      request<ConversationAvatarResponse | null>(
        "GET",
        `/v1/conversations/${encodeURIComponent(id)}/avatar`,
        {
          ...(options?.ifNoneMatch ? { headers: { "if-none-match": options.ifNoneMatch } } : {}),
          schema: ConversationAvatarResponseSchema,
          notModifiedValue: null,
        },
      )) as ApiClient["conversationsAvatar"],
    conversationsAcl: (id, body) =>
      request("PUT", `/v1/conversations/${encodeURIComponent(id)}/acl`, {
        body,
        expectEmpty: true,
      }),
    conversationsUpdate: (id, body) =>
      request("PATCH", `/v1/conversations/${encodeURIComponent(id)}`, {
        body,
        schema: ConversationUpdateResponseSchema,
      }),
    conversationsPendingAdd: (id, body) =>
      request("POST", `/v1/conversations/${encodeURIComponent(id)}/pending`, {
        body,
        schema: ConversationPendingAddResponseSchema,
      }),
    conversationsPendingRemove: (id, account) =>
      request(
        "DELETE",
        `/v1/conversations/${encodeURIComponent(id)}/pending/${encodeURIComponent(account)}`,
        {
          schema: ConversationPendingRemoveResponseSchema,
        },
      ),
    conversationsPendingComplete: (id, body) =>
      request("POST", `/v1/conversations/${encodeURIComponent(id)}/pending/complete`, {
        body,
        schema: ConversationPendingCompleteResponseSchema,
      }),
    topicsMessagesPost: (topicId, body, idempotencyKey) =>
      request("POST", `/v1/topics/${encodeURIComponent(topicId)}/messages`, {
        body,
        headers: { "idempotency-key": idempotencyKey },
        schema: TopicsMessagesPostResponseSchema,
      }),
    topicsMessagesGet: (topicId, query) => {
      const params = new URLSearchParams();
      if (query?.after !== undefined) params.set("after", String(query.after));
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      return request("GET", `/v1/topics/${encodeURIComponent(topicId)}/messages${suffix}`, {
        schema: TopicsMessagesGetResponseSchema,
      });
    },
    blobsCreate: (body) =>
      request("POST", "/v1/blobs", { body, schema: BlobsCreateResponseSchema }),
    blobsPresignUpload: (body) =>
      request("POST", "/v1/blobs/presign-upload", { body, schema: BlobsCreateResponseSchema }),
    blobsPresignDownload: (blobId) =>
      request("GET", `/v1/blobs/${encodeURIComponent(blobId)}/presign-download`, {
        schema: BlobsPresignDownloadResponseSchema,
      }),
    blobsGetUrl: (blobId) => joinUrl(options.baseUrl, `/v1/blobs/${encodeURIComponent(blobId)}`),
    pushSubscribe: (body) =>
      request("POST", "/v1/push/subscriptions", { body, schema: PushSubscribeResponseSchema }),
    pushUnsubscribe: (id) =>
      request("DELETE", `/v1/push/subscriptions/${encodeURIComponent(id)}`, { expectEmpty: true }),
    serversList: () =>
      request("GET", "/v1/servers", { schema: ServersListResponseSchema }),
    serversCreate: (body) => request("POST", "/v1/servers", { body, schema: ServerSchema }),
    serversGet: (id) =>
      request("GET", `/v1/servers/${encodeURIComponent(id)}`, { schema: ServerSchema }),
    serversUpdate: (id, body) =>
      request("PATCH", `/v1/servers/${encodeURIComponent(id)}`, {
        body,
        schema: ServerSchema,
      }),
    serversDelete: (id) =>
      request("DELETE", `/v1/servers/${encodeURIComponent(id)}`, { expectEmpty: true }),
    serversLeave: (id) =>
      request("POST", `/v1/servers/${encodeURIComponent(id)}/leave`, { expectEmpty: true }),
    serversRemoveMember: (id, account) =>
      request(
        "DELETE",
        `/v1/servers/${encodeURIComponent(id)}/members/${encodeURIComponent(account)}`,
        { expectEmpty: true },
      ),
    serversAvatar: ((id: string, options?: { ifNoneMatch?: string }) =>
      request<ServerAvatarResponse | null>(
        "GET",
        `/v1/servers/${encodeURIComponent(id)}/avatar`,
        {
          ...(options?.ifNoneMatch ? { headers: { "if-none-match": options.ifNoneMatch } } : {}),
          schema: ServerAvatarResponseSchema,
          notModifiedValue: null,
        },
      )) as ApiClient["serversAvatar"],
    serversGroupCreate: (id, body) =>
      request("POST", `/v1/servers/${encodeURIComponent(id)}/groups`, {
        body,
        schema: ServerGroupCreateResponseSchema,
      }),
    serversGroupAttach: (id, conversationId) =>
      request(
        "POST",
        `/v1/servers/${encodeURIComponent(id)}/groups/${encodeURIComponent(conversationId)}`,
        { expectEmpty: true },
      ),
    serversGroupDetach: (id, conversationId) =>
      request(
        "DELETE",
        `/v1/servers/${encodeURIComponent(id)}/groups/${encodeURIComponent(conversationId)}`,
        { expectEmpty: true },
      ),
    serversGroupJoin: (id, conversationId) =>
      request(
        "POST",
        `/v1/servers/${encodeURIComponent(id)}/groups/${encodeURIComponent(conversationId)}/join`,
        { schema: ServerGroupJoinResponseSchema },
      ),
    serversInvitesList: (id) =>
      request("GET", `/v1/servers/${encodeURIComponent(id)}/invites`, {
        schema: ServerInvitesListResponseSchema,
      }),
    serversChannelCreate: (id, body) =>
      request("POST", `/v1/servers/${encodeURIComponent(id)}/channels`, {
        body,
        schema: ServersChannelCreateResponseSchema,
      }),
    serversInvite: (id, body) =>
      request("POST", `/v1/servers/${encodeURIComponent(id)}/invites`, {
        ...(body ? { body } : {}),
        schema: ServersInviteResponseSchema,
      }),
    serversInviteRevoke: (id, code) =>
      request(
        "DELETE",
        `/v1/servers/${encodeURIComponent(id)}/invites/${encodeURIComponent(code)}`,
        { expectEmpty: true },
      ),
    invitesCreate: (body) =>
      request("POST", "/v1/invites", { body, schema: ServersInviteResponseSchema }),
    invitesGet: (code) =>
      request("GET", `/v1/invites/${encodeURIComponent(code)}`, {
        auth: "none",
        schema: InviteGetResponseSchema,
      }),
    invitesJoin: (code) =>
      request("POST", `/v1/invites/${encodeURIComponent(code)}/join`, {
        schema: InvitesRedeemResponseSchema,
      }),
    invitesRedeem: (code) =>
      request("POST", `/v1/invites/${encodeURIComponent(code)}/redeem`, {
        schema: InvitesRedeemResponseSchema,
      }),
    serversSetRole: (id, account, body) =>
      request(
        "PUT",
        `/v1/servers/${encodeURIComponent(id)}/members/${encodeURIComponent(account)}/role`,
        { body, expectEmpty: true },
      ),
    serversPending: (id) =>
      request("GET", `/v1/servers/${encodeURIComponent(id)}/pending`, {
        schema: ServersPendingResponseSchema,
      }),
    wsTicket: () =>
      request("POST", "/v1/ws/ticket", {
        schema: WsTicketResponseSchema,
      }),
    wsUrl: (ticket) => {
      const url = new URL(joinUrl(options.baseUrl, "/v1/ws"));
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("ticket", ticket);
      return url.toString();
    },
    exploreWallets: (query) => {
      const params = new URLSearchParams();
      if (query?.q !== undefined) params.set("q", query.q);
      if (query?.filter !== undefined) params.set("filter", query.filter);
      if (query?.tokenId !== undefined) params.set("tokenId", query.tokenId);
      if (query?.cursor !== undefined) params.set("cursor", query.cursor);
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      return request("GET", `/v1/explore/wallets${suffix}`, {
        auth: "none",
        schema: ExploreWalletsResponseSchema,
      });
    },
    exploreWallet: (accountOrHandle) =>
      request("GET", `/v1/explore/wallets/${encodeURIComponent(accountOrHandle)}`, {
        auth: "none",
        schema: ExploreWalletLookupResponseSchema,
      }),
    friendRequestsCreate: (body) =>
      request("POST", "/v1/friend-requests", {
        body,
        schema: FriendRequestsCreateResponseSchema,
      }),
    friendRequestsList: () =>
      request("GET", "/v1/friend-requests", { schema: FriendRequestsListResponseSchema }),
    friendRequestsAccept: (id) =>
      request("POST", `/v1/friend-requests/${encodeURIComponent(id)}/accept`, {
        schema: FriendRequestsAcceptResponseSchema,
      }),
    friendRequestsDecline: (id) =>
      request("POST", `/v1/friend-requests/${encodeURIComponent(id)}/decline`, {
        schema: FriendRequestsDeclineResponseSchema,
      }),
    friendsRemove: (account) =>
      request("DELETE", `/v1/friends/${encodeURIComponent(account)}`, {
        schema: FriendsRemoveResponseSchema,
      }),
    pendingDmsUpsert: (body) =>
      request("POST", "/v1/pending-dms", {
        body,
        schema: PendingDmUpsertResponseSchema,
      }),
    pendingDmsList: () =>
      request("GET", "/v1/pending-dms", {
        schema: PendingDmsListResponseSchema,
      }),
    pendingDmsFlushed: (id) =>
      request("POST", `/v1/pending-dms/${encodeURIComponent(id)}/flushed`, {
        schema: PendingDmFlushedResponseSchema,
      }),
    pendingDmsDismissIncoming: (sender) =>
      request("POST", `/v1/pending-dms/incoming/${encodeURIComponent(sender)}/dismiss`, {
        schema: PendingDmDismissResponseSchema,
      }),
    exploreServers: (query) => {
      const params = new URLSearchParams();
      if (query?.q !== undefined) params.set("q", query.q);
      if (query?.cursor !== undefined) params.set("cursor", query.cursor);
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      return request("GET", `/v1/explore/servers${suffix}`, {
        auth: "none",
        schema: ExploreServersResponseSchema,
      });
    },
  };
}
