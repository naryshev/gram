import type { AccountId, Network } from "@gram/protocol";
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
   * Sign ASCII bytes and return the raw signer signature. Call only from a
   * user gesture, never from background code. The history-backup client uses
   * this for local key material; login keeps using `signLoginMessage`.
   */
  signMessage(
    accountId: string,
    bytes: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
  sessionState(accountId: string): "live" | "unknown" | "gone";
  reconnect(accountId: string): Promise<HederaWalletSession>;
  disconnect(accountId: string): Promise<void>;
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
