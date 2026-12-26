import { parseAccountId } from "../lib/account.js";
import type { WalletConnector, WalletSession } from "./interfaces.js";

export const SUPPORTED_WALLETS = [
  { id: "hashpack", label: "HashPack" },
  { id: "kabila", label: "Kabila" },
  { id: "blade", label: "Blade" },
  { id: "walletconnect", label: "WalletConnect" },
] as const;

export type SupportedWalletId = (typeof SUPPORTED_WALLETS)[number]["id"];

export const CHAIN_CONNECTOR_PENDING =
  "Live Hedera WalletConnect lands with Chain's ledger package. Use demo mode to keep chatting locally.";

/**
 * Adapter boundary for Chain's `WalletConnector`. Until `@gram/chain` ships,
 * live wallet buttons surface a clear error. Inject a real connector later
 * without changing the UI.
 */
export function createPendingChainConnector(walletName: string): WalletConnector {
  return {
    async connect() {
      throw new Error(`${walletName}: ${CHAIN_CONNECTOR_PENDING}`);
    },
    async restore() {
      return null;
    },
  };
}

/** Reject a session whose account is not native `0.0.<num>` on mainnet. */
export function assertMainnetSession(session: WalletSession): WalletSession {
  const parsed = parseAccountId(session.accountId);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  if (session.network !== "mainnet") {
    throw new Error("Gram runs on Hedera mainnet. This wallet session is on another network.");
  }
  return { ...session, accountId: parsed.accountId };
}

export async function connectWallet(connector: WalletConnector): Promise<WalletSession> {
  return assertMainnetSession(await connector.connect());
}
