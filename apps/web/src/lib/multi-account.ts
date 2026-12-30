import type { AccountId, Network } from "@gram/protocol";
import { isHederaWalletSession, type HederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletConnector, WalletSession } from "../adapters/interfaces.js";
import { assertMainnetSession } from "../adapters/chain-wallet.js";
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
  /** True after this device's Ed25519 key successfully authenticated with the API (metadata only; never tokens or keys). */
  deviceLinked?: boolean;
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
    "gram-groups",
    "gram-self-notes",
    "gram-self-bubbles",
    "gram-bubbles",
    "gram-dir-topic",
  ];
  return [
    ...chatServicePrefixes.map((prefix) => `${prefix}:${accountId}`),
    friendsStorageKey(accountId),
    notificationsStorageKey(accountId),
    serversStorageKey(accountId),
    invitesStorageKey(accountId),
    pendingGroupMembersStorageKey(accountId),
    messageUxStorageKey(accountId),
    pendingControlsStorageKey(accountId),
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
        ...(entry.deviceLinked === true ? { deviceLinked: true } : {}),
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
    ...(existing?.deviceLinked ? { deviceLinked: true } : {}),
    addedAt: existing?.addedAt ?? now,
    lastActiveAt: now,
  };
  const next = existing
    ? current.map((item) => (item.accountId === valid.accountId ? nextEntry : item))
    : [...current, nextEntry];
  writeStoredAccounts(next);
  return next;
}

export function markAccountDeviceLinked(accountId: string, linked: boolean): void {
  const current = readStoredAccounts();
  let changed = false;
  const next = current.map((item) => {
    if (item.accountId !== accountId) return item;
    const prev = Boolean(item.deviceLinked);
    if (prev === linked) return item;
    changed = true;
    if (linked) return { ...item, deviceLinked: true };
    const { deviceLinked: _dropped, ...rest } = item;
    return rest;
  });
  if (changed) writeStoredAccounts(next);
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
    // Persistent sign-in: an account with an active linked device key in IndexedDB
    // re-mints a short-lived API token on launch/switch without prompting the wallet.
    const stored = readStoredAccounts().find((item) => item.accountId === accountId);
    if (stored?.deviceLinked) {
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
    const reconnected = assertMainnetSession(await connector.connect());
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
    async executeTransaction(transactionBytes: Uint8Array) {
      return (await requireLive()).executeTransaction(transactionBytes);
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
