import { useSession } from "../state/session.js";
import { useWalletAccounts } from "./accounts.js";

/**
 * Multi-account adapter for the Settings Account page. Backed by Client's
 * `useWalletAccounts()` from `lib/accounts.ts`.
 */
export type WalletAccountStatus = "signed-in" | "needs-sign-in";

export interface WalletAccountSummary {
  accountId: string;
  displayName?: string;
  avatarUrl?: string;
  status: WalletAccountStatus;
  isActive: boolean;
  lastUsedAt?: number;
}

export interface UseWalletAccountsResult {
  accounts: WalletAccountSummary[];
  activeAccountId: string | null;
  switchAccount(id: string): Promise<void>;
  signOut(id: string): Promise<void>;
  addAccount(): Promise<void>;
}

export interface SignedInWallets extends UseWalletAccountsResult {
  /** True when the real multi-account hook is available. */
  multiAccount: boolean;
}

const useWalletAccountsImpl = useWalletAccounts;

export function useSignedInWallets(): SignedInWallets {
  const state = useWalletAccountsImpl();
  return { ...state, multiAccount: true };
}

/** Non-hook read of the signed-in wallets (current account only until multi-account lands). */
export function getSignedInWallets(): WalletAccountSummary[] {
  const { session, profiles } = useSession.getState();
  if (!session) return [];
  const profile = profiles[session.accountId];
  const summary: WalletAccountSummary = { accountId: session.accountId, status: "signed-in", isActive: true };
  if (profile?.displayName) summary.displayName = profile.displayName;
  if (profile?.avatarUrl) summary.avatarUrl = profile.avatarUrl;
  return [summary];
}
