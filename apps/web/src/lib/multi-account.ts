import type { AccountId, Network } from "@gram/protocol";
import { isHederaWalletSession, type HederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletConnector, WalletSession } from "../adapters/interfaces.js";
import { assertMainnetSession } from "../adapters/chain-wallet.js";
import { connectAdditionalWallet, hasLiveWalletSession } from "../adapters/wallet-connect.js";
import { isJwtExpired, readStoredTokens, writeStoredTokens } from "./api-session.js";
import { clearPendingControls, pendingControlsStorageKey } from "./message-control.js";
import { friendsStorageKey } from "./friends.js";
import { pendingGroupMembersStorageKey } from "./group-pending.js";
import { notificationsStorageKey } from "./notifications.js";
import { invitesStorageKey, serversStorageKey } from "./servers.js";
import { messageUxStorageKey } from "./message-ux.js";
import { deleteKeystoreEntriesForAccount } from "./keystore-idb.js";
import { clearMessageUx } from "./message-ux.js";
import { parseAccountId } from "./account.js";
import {
  forgetPendingDmKey,
  pendingDmFlushedMarkerKey,
  pendingDmStorageKey,
  pendingDmUpsertFailedKey,
} from "./pending-dms.js";

const ACCOUNTS_KEY = "gram-accounts-v1";
const ACTIVE_ACCOUNT_KEY = "gram-active-account-v1";
const NEEDS_RESIGN_KEY = "gram-accounts-needs-resign-v1";

export type AccountAuthStatus = "signed-in" | "needs-resign";

export interface StoredAccountEntry {
  accountId: AccountId;
  network: Network;
  walletName?: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  addedAt: string;
  lastActiveAt: string;
}

/**
 * Every per-account localStorage key for `accountId`. Keys owned by other modules are
 * built with those modules' exported key builders so the cleanup cannot drift from them.
 */
export function perAccountStorageKeys(accountId: string): string[] {
  const chatServicePrefixes = [
    "gram-inbox",
    "gram-threads",
    "gram-cursors",
    "gram-thread-starts",
    "gram-payments",
    "gram-pending-payments",
    "gram-confirmed-payments",
    "gram-recent-payments",
    "gram-uncertain-payments",
    "gram-uncertain-overflow",
    "gram-payment-generation",
    "gram-groups",
    "gram-self-notes",
    "gram-self-bubbles",
    "gram-bubbles",
    "gram-dir-topic",
  ];
  return [
    ...chatServicePrefixes.map((prefix) => `${prefix}:${accountId}`),
    "gram-chat-state-synced:" + accountId,
    "gram-settings:" + accountId,
    "gram-local-device:" + accountId,
    "gram-device-reset:" + accountId,
    "gram-device-reset-revoke:" + accountId,
    "gram-device-reset-old:" + accountId,
    "gram-device-reset-choice:" + accountId,
    "gram-device-reset-cleanup:" + accountId,
    friendsStorageKey(accountId),
    notificationsStorageKey(accountId),
    serversStorageKey(accountId),
    invitesStorageKey(accountId),
    pendingGroupMembersStorageKey(accountId),
    messageUxStorageKey(accountId),
    pendingControlsStorageKey(accountId),
    // Encrypted pending-DM queue ciphertext plus its per-account retry markers.
    pendingDmStorageKey(accountId),
    pendingDmFlushedMarkerKey(accountId),
    pendingDmUpsertFailedKey(accountId),
  ];
}

/** Shared JSON maps keyed by `accountId` where only the target entry is removed. */
const SHARED_ACCOUNT_MAP_KEYS = [
  "gram-thread-prefs",
  "gram-group-settings",
  "gram-group-system-events",
] as const;

/** In-memory live WalletConnect sessions keyed by accountId (never persisted). */
const liveWalletSessions = new Map<string, WalletSession>();

/**
 * Sessions rebuilt from storage (and splash-gated wrappers around any session).
 * These are not live wallet connections: registering one would make
 * sessionForStoredAccount() hand it back as "live" and recurse into itself.
 */
const nonLiveSessions = new WeakSet<object>();

/** Mark a wrapper (e.g. the splash-release gate) as not being a live wallet connection. */
export function markSessionNotLive(session: object): void {
  nonLiveSessions.add(session);
}

export function registerLiveWalletSession(session: WalletSession): void {
  if (nonLiveSessions.has(session)) return;
  liveWalletSessions.set(session.accountId, session);
}

export function getLiveWalletSession(accountId: string): WalletSession | null {
  return liveWalletSessions.get(accountId) ?? null;
}

export function unregisterLiveWalletSession(accountId: string): void {
  liveWalletSessions.delete(accountId);
}

export function clearLiveWalletSessionsForTests(): void {
  liveWalletSessions.clear();
}

export function readStoredAccounts(): StoredAccountEntry[] {
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: StoredAccountEntry[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Partial<StoredAccountEntry>;
      if (typeof entry.accountId !== "string") continue;
      const valid = parseAccountId(entry.accountId);
      if (!valid.ok || seen.has(valid.accountId)) continue;
      seen.add(valid.accountId);
      out.push({
        accountId: valid.accountId,
        network: "mainnet",
        ...(typeof entry.walletName === "string" ? { walletName: entry.walletName } : {}),
        ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
        ...(entry.avatarUrl !== undefined ? { avatarUrl: entry.avatarUrl } : {}),
        addedAt: typeof entry.addedAt === "string" ? entry.addedAt : new Date().toISOString(),
        lastActiveAt:
          typeof entry.lastActiveAt === "string" ? entry.lastActiveAt : new Date().toISOString(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function writeStoredAccounts(entries: StoredAccountEntry[]): void {
  if (entries.length === 0) {
    localStorage.removeItem(ACCOUNTS_KEY);
    return;
  }
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(entries));
}

export function upsertStoredAccount(
  input: Pick<StoredAccountEntry, "accountId" | "network"> &
    Partial<Pick<StoredAccountEntry, "walletName" | "displayName" | "avatarUrl">>,
): StoredAccountEntry[] {
  const valid = parseAccountId(input.accountId);
  if (!valid.ok) return readStoredAccounts();
  const now = new Date().toISOString();
  const current = readStoredAccounts();
  const existing = current.find((item) => item.accountId === valid.accountId);
  const nextEntry: StoredAccountEntry = {
    accountId: valid.accountId,
    network: input.network,
    walletName: input.walletName ?? existing?.walletName,
    displayName: input.displayName !== undefined ? input.displayName : existing?.displayName,
    avatarUrl: input.avatarUrl !== undefined ? input.avatarUrl : existing?.avatarUrl,
    addedAt: existing?.addedAt ?? now,
    lastActiveAt: now,
  };
  const next = existing
    ? current.map((item) => (item.accountId === valid.accountId ? nextEntry : item))
    : [...current, nextEntry];
  writeStoredAccounts(next);
  return next;
}

export function removeStoredAccount(accountId: string): StoredAccountEntry[] {
  const next = readStoredAccounts().filter((item) => item.accountId !== accountId);
  writeStoredAccounts(next);
  markAccountNeedsResign(accountId, false);
  if (readActiveAccountId() === accountId) {
    writeActiveAccountId(next[0]?.accountId ?? null);
  }
  return next;
}

export function readActiveAccountId(): AccountId | null {
  try {
    const raw = localStorage.getItem(ACTIVE_ACCOUNT_KEY);
    if (!raw) return null;
    const valid = parseAccountId(raw);
    return valid.ok ? valid.accountId : null;
  } catch {
    return null;
  }
}

export function writeActiveAccountId(accountId: AccountId | null): void {
  if (!accountId) {
    localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    return;
  }
  localStorage.setItem(ACTIVE_ACCOUNT_KEY, accountId);
}

function readNeedsResignMap(): Record<string, boolean> {
  try {
    const raw = sessionStorage.getItem(NEEDS_RESIGN_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, boolean>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function markAccountNeedsResign(accountId: string, needs: boolean): void {
  const map = readNeedsResignMap();
  if (needs) {
    map[accountId] = true;
  } else {
    delete map[accountId];
  }
  if (Object.keys(map).length === 0) {
    sessionStorage.removeItem(NEEDS_RESIGN_KEY);
  } else {
    sessionStorage.setItem(NEEDS_RESIGN_KEY, JSON.stringify(map));
  }
}

export function isAccountMarkedNeedsResign(accountId: string): boolean {
  return Boolean(readNeedsResignMap()[accountId]);
}

/**
 * Determine whether a stored account is "Signed in" (green) or "Needs to sign again" (amber).
 *
 * "Needs to sign again" applies when:
 * - No stored auth tokens exist for this account, OR
 * - Its refresh token (or access token) JWT is expired, OR
 * - The account is marked as needing re-auth / device link (e.g. after 401 or pending link).
 */
export function getAccountAuthStatus(
  accountId: string,
  options?: {
    activeAccountId?: string | null;
    deviceLinkPending?: boolean;
    hasActiveSession?: boolean;
    nowMs?: number;
  },
): AccountAuthStatus {
  if (isAccountMarkedNeedsResign(accountId)) return "needs-resign";
  if (options?.activeAccountId === accountId && options.deviceLinkPending) {
    return "needs-resign";
  }
  const tokens = readStoredTokens(accountId);
  if (!tokens) {
    // Active session connected in memory (e.g. when API URL is not configured) is signed in.
    if (options?.activeAccountId === accountId && options.hasActiveSession) {
      return "signed-in";
    }
    return "needs-resign";
  }
  const now = options?.nowMs ?? Date.now();
  if (isJwtExpired(tokens.refresh, now)) return "needs-resign";
  return "signed-in";
}

/**
 * Delete ONLY `accountId`'s IndexedDB keystore entries (device secret, MLS state).
 * Resolves even when IndexedDB is unavailable.
 */
export async function clearAccountKeystore(accountId: string): Promise<void> {
  try {
    await deleteKeystoreEntriesForAccount(accountId);
  } catch {
    // Best effort: localStorage/session cleanup already ran.
  }
}

/**
 * Delete ONLY one account's pending-DM queue key (IndexedDB namespace
 * "pending-dms:<account>") and its in-memory cache. Other accounts untouched.
 */
export async function clearAccountPendingDmKey(accountId: string): Promise<void> {
  try {
    await forgetPendingDmKey(accountId);
  } catch {
    // Best effort.
  }
}

/**
 * Clear ONLY `accountId`'s local caches and auth tokens.
 * Other accounts' caches, tokens, and registry entries remain completely untouched.
 */
export function clearAccountLocalData(accountId: string): void {
  writeStoredTokens(accountId, null);
  clearMessageUx(accountId);
  clearPendingControls(accountId);
  for (const key of perAccountStorageKeys(accountId)) {
    localStorage.removeItem(key);
  }
  const generationPrefix = `gram-payment-generation:${accountId}`;
  const generationKeys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key === generationPrefix || key?.startsWith(`${generationPrefix}:`)) generationKeys.push(key);
  }
  for (const key of generationKeys) localStorage.removeItem(key);
  for (const sharedKey of SHARED_ACCOUNT_MAP_KEYS) {
    try {
      const raw = localStorage.getItem(sharedKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && accountId in parsed) {
        delete parsed[accountId];
        if (Object.keys(parsed).length === 0) {
          localStorage.removeItem(sharedKey);
        } else {
          localStorage.setItem(sharedKey, JSON.stringify(parsed));
        }
      }
    } catch {
      // Leave malformed shared entries untouched rather than wiping other accounts.
    }
  }
  unregisterLiveWalletSession(accountId);
  removeStoredAccount(accountId);
}

/**
 * Build a WalletSession for switching to a stored account on this device.
 * If a live WalletConnect session already exists in memory for `entry.accountId`,
 * reuse it; otherwise return a session wrapper that reconnects WalletConnect
 * only if an interactive wallet signature (`signMessage`) is required.
 */
export function sessionForStoredAccount(
  entry: StoredAccountEntry,
  connector: WalletConnector,
): HederaWalletSession {
  const live = getLiveWalletSession(entry.accountId);
  if (live && isHederaWalletSession(live)) return live;

  async function requireLive(): Promise<HederaWalletSession> {
    const currentLive = getLiveWalletSession(entry.accountId);
    if (currentLive && isHederaWalletSession(currentLive)) return currentLive;
    const reconnected = assertMainnetSession(hasLiveWalletSession() ? await connectAdditionalWallet() : await connector.connect());
    if (reconnected.accountId !== entry.accountId) {
      throw new Error(
        `Connected wallet ${reconnected.accountId} does not match ${entry.accountId}. Switch to ${entry.accountId} in your wallet and try again.`,
      );
    }
    if (!isHederaWalletSession(reconnected)) {
      throw new Error("Connected wallet cannot sign Hedera transactions.");
    }
    registerLiveWalletSession(reconnected);
    return reconnected;
  }

  const stored: HederaWalletSession = {
    accountId: entry.accountId,
    network: entry.network,
    walletName: entry.walletName,
    async signMessage(ascii: string) {
      return (await requireLive()).signMessage(ascii);
    },
    async signBinding(input, options) {
      const live = await requireLive();
      if (!live.signBinding) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signBinding(input, options);
    },
    async signRevocation(input, options) {
      const live = await requireLive();
      if (!live.signRevocation) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signRevocation(input, options);
    },
    async signLogin(messageString, options) {
      const live = await requireLive();
      if (!live.signLogin) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signLogin(messageString, options);
    },
    async signManageDevices(messageString, options) {
      const live = await requireLive();
      if (!live.signManageDevices) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signManageDevices(messageString, options);
    },
    async signDeviceReset(input, options) {
      const live = await requireLive();
      if (!live.signDeviceReset) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signDeviceReset(input, options);
    },
    async signHistoryBackup(gesture, text, options) {
      const live = await requireLive();
      if (!live.signHistoryBackup) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signHistoryBackup(gesture, text, options);
    },
    async signAppAdmin(text, options) {
      const live = await requireLive();
      if (!live.signAppAdmin) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signAppAdmin(text, options);
    },
    async signAppRegistration(text, options) {
      const live = await requireLive();
      if (!live.signAppRegistration) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signAppRegistration(text, options);
    },
    async signAppManage(text, options) {
      const live = await requireLive();
      if (!live.signAppManage) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signAppManage(text, options);
    },
    async signAppKeysRevokeAll(text, options) {
      const live = await requireLive();
      if (!live.signAppKeysRevokeAll) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signAppKeysRevokeAll(text, options);
    },
    async signBusinessDeviceRegistration(text, options) {
      const live = await requireLive();
      if (!live.signBusinessDeviceRegistration) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signBusinessDeviceRegistration(text, options);
    },
    async signBusinessDevicesRevokeAll(text, options) {
      const live = await requireLive();
      if (!live.signBusinessDevicesRevokeAll) throw new Error("WalletConnect signs only through typed domain methods.");
      return live.signBusinessDevicesRevokeAll(text, options);
    },
    async executeTransaction(transactionBytes: Uint8Array, options?: { beforeRequest?: () => void }) {
      return (await requireLive()).executeTransaction(transactionBytes, options);
    },
    async disconnect() {
      const currentLive = getLiveWalletSession(entry.accountId);
      unregisterLiveWalletSession(entry.accountId);
      if (currentLive) {
        await currentLive.disconnect();
      }
    },
  };
  nonLiveSessions.add(stored);
  return stored;}
