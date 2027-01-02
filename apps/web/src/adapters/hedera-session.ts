import type { AccountId, Network } from "@gram/protocol";
import type { WalletSession } from "./interfaces.js";

export interface HederaWalletSession extends WalletSession {
  executeTransaction(
    transactionBytes: Uint8Array,
    options?: { beforeRequest?: () => void },
  ): Promise<{ transactionId: string }>;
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
