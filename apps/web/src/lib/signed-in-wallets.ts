import { useSession } from "../state/session.js";

/**
 * Multi-account adapter.
 *
 * Client owns `apps/web/src/lib/accounts.ts`, which is not on main yet and
 * exports `useWalletAccounts()`. The shape is mirrored here. The module is
 * picked up through `import.meta.glob` so this builds while the file is
 * absent; until it lands, the adapter falls back to the single current
 * account from the session store and reports `multiAccount: false`.
 *
 * Once Client's PR #60 merges, the glob picks up `accounts.ts` automatically.
 * To make the dependency explicit, replace the glob below with the one-line
 * import `import { useWalletAccounts } from "./accounts.js";` and set
 * `realHook` to `useWalletAccounts`. The local types mirror #60's
 * `WalletAccountSummary`, `WalletAccountStatus` and `UseWalletAccountsResult`.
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

type UseWalletAccounts = () => UseWalletAccountsResult;

const modules = import.meta.glob<{ useWalletAccounts?: UseWalletAccounts }>("./accounts.ts", {
  eager: true,
});

const realHook: UseWalletAccounts | null =
  Object.values(modules).find((mod) => typeof mod.useWalletAccounts === "function")?.useWalletAccounts ??
  null;

const noop = async () => undefined;

function useSingleAccountFallback(): UseWalletAccountsResult {
  const session = useSession((state) => state.session);
  const profiles = useSession((state) => state.profiles);
  if (!session) {
    return { accounts: [], activeAccountId: null, switchAccount: noop, signOut: noop, addAccount: noop };
  }
  const profile = profiles[session.accountId];
  const summary: WalletAccountSummary = {
    accountId: session.accountId,
    status: "signed-in",
    isActive: true,
  };
  if (profile?.displayName) summary.displayName = profile.displayName;
  if (profile?.avatarUrl) summary.avatarUrl = profile.avatarUrl;
  return {
    accounts: [summary],
    activeAccountId: session.accountId,
    switchAccount: noop,
    signOut: noop,
    addAccount: noop,
  };
}

const useWalletAccountsImpl: UseWalletAccounts = realHook ?? useSingleAccountFallback;

export function useSignedInWallets(): SignedInWallets {
  const state = useWalletAccountsImpl();
  return { ...state, multiAccount: realHook !== null };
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
