/**
 * Ledger-side §11.3 interfaces, copied here so the client can compile before
 * Chain lands `packages/chain`. These signatures are frozen: extend, don't mutate.
 * When `@gram/chain` publishes the same names, the app will import them from there.
 *
 * Profile customizations sit beside `WalletSession` rather than on it, so the
 * frozen connect/sign/disconnect surface stays unchanged.
 */
import type {
  AccountId,
  BindingInput,
  Bytes,
  AppManageMutation,
  DeviceResetFields,
  LedgerMessage,
  Network,
  RevocationInput,
  TopicId,
} from "@gram/protocol";
import type { WalletProfile } from "../lib/profile.js";

export interface WalletSignOptions {
  signal?: AbortSignal;
}

/** Single-use token created synchronously inside a tap handler. */
export interface WalletGesture {
  readonly createdAt: number;
}

export interface WalletSession {
  accountId: AccountId;
  network: Network;
  walletName?: string;
  signMessage(ascii: string): Promise<{ signatureMapB64url: string }>;
  signBinding?(
    input: BindingInput,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signRevocation?(
    input: RevocationInput,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signLogin?(
    messageString: string,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string }>;
  signManageDevices?(
    messageString: string,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string }>;
  signDeviceReset?(
    input: DeviceResetFields,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signHistoryBackup?(
    gesture: WalletGesture,
    text: string,
    options?: WalletSignOptions,
  ): Promise<Uint8Array>;
  signAppAdmin?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppRegistration?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppManage?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal; mutation: AppManageMutation },
  ): Promise<{ signatureMapB64url: string }>;
  signAppKeysRevokeAll?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDeviceRegistration?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDevicesRevokeAll?(
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  disconnect(): Promise<void>;
}

export type WalletSessionState = "live" | "unknown" | "gone";

export interface WalletConnector {
  connect(): Promise<WalletSession>;
  /**
   * Explicit reconnect for one account. Reuses a live session when it still
   * exists. Existing callers may omit `accountId`; the active account is used.
   */
  reconnect?(accountId?: string): Promise<WalletSession>;
  restore(): Promise<WalletSession | null>;
  sessionState?(accountId: string): WalletSessionState;
  disconnect?(accountId: string): Promise<void>;
  signLoginMessage?(
    accountId: string,
    messageString: string,
    options?: WalletSignOptions,
  ): Promise<{ signatureMapB64url: string }>;
  /**
   * History-backup signature. `text` must be the crypto-owned unlock text.
   * `gesture` must be created synchronously in the tap handler and is single-use.
   */
  signHistoryBackupMessage?(
    accountId: string,
    gesture: WalletGesture,
    text: string,
    options?: WalletSignOptions,
  ): Promise<Uint8Array>;
  signAppAdmin?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppRegistration?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppManage?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal; mutation: AppManageMutation },
  ): Promise<{ signatureMapB64url: string }>;
  signAppKeysRevokeAll?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDeviceRegistration?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDevicesRevokeAll?(
    accountId: string,
    text: string,
    options: { gesture: WalletGesture; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
}

/**
 * Optional additive hook for a connected wallet that can expose its own
 * profile customizations (display name, avatar/PFP). Implementations must
 * treat the result as display-only metadata.
 */
export interface ProfileAwareConnector extends WalletConnector {
  readProfile(accountId: AccountId): Promise<WalletProfile | null>;
}

export function isProfileAwareConnector(
  connector: WalletConnector,
): connector is ProfileAwareConnector {
  return typeof (connector as ProfileAwareConnector).readProfile === "function";
}

export interface MirrorReader {
  getAccountKey(
    a: AccountId,
  ): Promise<{ type: "ED25519" | "ECDSA_SECP256K1"; keyHex: string } | { type: "UNSUPPORTED" }>;
  getMessages(
    t: TopicId,
    o: { afterTimestamp?: string; afterSequence?: number; limit?: number },
  ): Promise<LedgerMessage[]>;
  watch(t: TopicId, from: { afterSequence: number }, cb: (m: LedgerMessage) => void): () => void;
}

export interface HederaSubmitter {
  createTopic(o: { memo: string; submitKey?: boolean; adminKey?: boolean }): Promise<TopicId>;
  submit(
    t: TopicId,
    payload: Bytes,
    o?: { maxChunks?: number },
  ): Promise<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }>;
}

export type FakeLedger = MirrorReader & HederaSubmitter;
