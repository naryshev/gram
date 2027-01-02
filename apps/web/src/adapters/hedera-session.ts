import type {
  AccountId,
  AppManageMutation,
  BindingInput,
  DeviceResetFields,
  Network,
  RevocationInput,
} from "@gram/protocol";
import type { WalletSession } from "./interfaces.js";

export interface HederaWalletSession extends WalletSession {
  executeTransaction(
    transactionBytes: Uint8Array,
    options?: { beforeRequest?: () => void },
  ): Promise<{ transactionId: string }>;
}

/** Client-facing WalletConnect lifecycle. `restore` never prompts. */
export interface WalletConnectLifecycle {
  connect(): Promise<HederaWalletSession>;
  restore(): Promise<HederaWalletSession | null>;
  signLoginMessage(
    accountId: string,
    messageString: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  /**
   * Sign caller-supplied history-backup unlock text and return the raw signer
   * signature. The adapter does not build that text. Call only from a user
   * gesture with a token from `createWalletGesture()`, never from background
   * code. Login keeps using `signLoginMessage`.
   */
  signHistoryBackupMessage(
    accountId: string,
    gesture: { readonly createdAt: number },
    text: string,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
  sessionState(accountId: string): "live" | "unknown" | "gone";
  reconnect(accountId: string): Promise<HederaWalletSession>;
  disconnect(accountId: string): Promise<void>;
  signBinding(
    accountId: string,
    input: BindingInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signRevocation(
    accountId: string,
    input: RevocationInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signManageDevices(
    accountId: string,
    messageString: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signDeviceReset(
    accountId: string,
    input: DeviceResetFields,
    options?: { signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string; text: string }>;
  signAppAdmin(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppRegistration(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signAppManage(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal; mutation?: AppManageMutation },
  ): Promise<{ signatureMapB64url: string }>;
  signAppKeysRevokeAll(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDeviceRegistration(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
  signBusinessDevicesRevokeAll(
    accountId: string,
    text: string,
    options: { gesture: { readonly createdAt: number }; signal?: AbortSignal },
  ): Promise<{ signatureMapB64url: string }>;
}

export function isHederaWalletSession(session: WalletSession): session is HederaWalletSession {
  return typeof (session as HederaWalletSession).executeTransaction === "function";
}

export function createMemorySession(options: {
  accountId: AccountId;
  network?: Network;
  walletName?: string;
  signMessage?: WalletSession["signMessage"];
  executeTransaction?: HederaWalletSession["executeTransaction"];
}): HederaWalletSession {
  return {
    accountId: options.accountId,
    network: options.network ?? "mainnet",
    walletName: options.walletName,
    signMessage:
      options.signMessage ??
      (async () => {
        throw new Error("signMessage is not available");
      }),
    executeTransaction:
      options.executeTransaction ??
      (async (_bytes, requestOptions) => {
        requestOptions?.beforeRequest?.();
        throw new Error("executeTransaction is not available");
      }),
    async disconnect() {},
  };
}
