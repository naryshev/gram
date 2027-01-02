import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router";
import { connectWallet } from "../adapters/chain-wallet.js";
import { connectAdditionalWallet } from "../adapters/wallet-connect.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import {
  getAccountAuthStatus,
  readStoredAccounts,
  sessionForStoredAccount,
} from "./multi-account.js";
import { resolveWalletProfile } from "./profile.js";
import { useSession } from "../state/session.js";
import { gateSessionUntilSplashRelease } from "../state/splash-release.js";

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

function parseTimestampMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Shared multi-account hook for the top-left ••• account switcher and
 * the Settings Account page.
 */
export function useWalletAccounts(): UseWalletAccountsResult {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const session = useSession((state) => state.session);
  const storedAccounts = useSession((state) => state.accounts);
  const profiles = useSession((state) => state.profiles);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const refreshAccounts = useSession((state) => state.refreshAccounts);
  const reset = useSession((state) => state.reset);

  const activeAccountId = session?.accountId ?? null;
  const deviceLinkPending = Boolean(runtime.chat.deviceLinkPending?.());

  const accounts = useMemo<WalletAccountSummary[]>(() => {
    return storedAccounts.map((entry) => {
      const liveProfile = profiles[entry.accountId];
      const displayName = liveProfile?.displayName?.trim() || entry.displayName?.trim() || undefined;
      const avatarUrl = liveProfile?.avatarUrl || entry.avatarUrl || undefined;
      const rawStatus = getAccountAuthStatus(entry.accountId, {
        activeAccountId,
        deviceLinkPending,
        hasActiveSession: Boolean(session),
      });
      const status: WalletAccountStatus =
        rawStatus === "signed-in" ? "signed-in" : "needs-sign-in";
      return {
        accountId: entry.accountId,
        ...(displayName ? { displayName } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        status,
        isActive: activeAccountId === entry.accountId,
        ...(parseTimestampMs(entry.lastActiveAt) !== undefined
          ? { lastUsedAt: parseTimestampMs(entry.lastActiveAt) }
          : {}),
      };
    });
  }, [activeAccountId, deviceLinkPending, profiles, session, storedAccounts]);

  const switchAccount = useCallback(
    async (id: string) => {
      if (useSession.getState().session?.accountId === id) return;
      const entry = readStoredAccounts().find((item) => item.accountId === id);
      if (!entry) throw new Error(`Account ${id} is not signed in on this device.`);
      const nextSession = gateSessionUntilSplashRelease(sessionForStoredAccount(entry, runtime.connector));
      runtime.chat.detachAccount?.();
      setSession(nextSession);
      void resolveWalletProfile(nextSession.accountId, runtime.profileProviders)
        .then((profile) => {
          if (useSession.getState().session?.accountId === nextSession.accountId) {
            setProfile(nextSession.accountId, profile);
          }
        })
        .catch(() => {});
      await runtime.chat.ensureReady(nextSession, { interactiveDeviceLink: false });
      await runtime.chat.openSelf();
      navigate(`/chats/${nextSession.accountId}`);
    },
    [navigate, runtime, setProfile, setSession],
  );

  const signOut = useCallback(
    async (id: string) => {
      const currentSession = useSession.getState().session;
      const wasActive = currentSession?.accountId === id;
      if (runtime.chat.signOutAccount) {
        await runtime.chat.signOutAccount(id);
      } else if (wasActive) {
        runtime.chat.disconnect();
      }
      refreshAccounts();
      const remaining = useSession.getState().accounts;
      if (remaining.length > 0) {
        try {
          await runtime.connector.disconnect?.(id);
        } catch {
          // Keep remaining accounts usable even if wallet relay disconnect fails.
        }
      }
      if (wasActive) {
        if (remaining.length > 0) {
          const fallback = remaining[0]!;
          const nextSession = gateSessionUntilSplashRelease(sessionForStoredAccount(fallback, runtime.connector));
          setSession(nextSession);
          await runtime.chat.ensureReady(nextSession, { interactiveDeviceLink: false });
          await runtime.chat.openSelf();
          navigate(`/chats/${nextSession.accountId}`);
        } else {
          reset();
          try {
            await currentSession?.disconnect();
          } catch {
            // Local state already cleared.
          }
        }
      }
    },
    [navigate, refreshAccounts, reset, runtime, setSession],
  );

  const addAccount = useCallback(async () => {
    const currentSession = useSession.getState().session;
    // Fresh pairing: connector.connect() would reuse the current wallet session and
    // just reopen the self chat. Never disconnects the current account.
    const next = currentSession
      ? await connectAdditionalWallet()
      : await connectWallet(runtime.connector);
    if (currentSession && currentSession.accountId === next.accountId) {
      throw new Error(
        `That wallet is already signed in as ${next.accountId}. Choose a different account in your wallet and try again.`,
      );
    }
    if (currentSession && currentSession.accountId !== next.accountId) {
      runtime.chat.detachAccount?.();
    }
    setSession(next);
    void resolveWalletProfile(next.accountId, runtime.profileProviders)
      .then((profile) => {
        if (useSession.getState().session?.accountId === next.accountId) {
          setProfile(next.accountId, profile);
        }
      })
      .catch(() => {});
    await runtime.chat.ensureReady(next, { explicitDeviceLink: true });
    await runtime.chat.openSelf();
    navigate(`/chats/${next.accountId}`);
  }, [navigate, runtime, setProfile, setSession]);

  return {
    accounts,
    activeAccountId,
    switchAccount,
    signOut,
    addAccount,
  };
}
