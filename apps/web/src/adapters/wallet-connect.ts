import {
  HISTORY_BACKUP_HEADER,
  HISTORY_BACKUP_PREFIX,
  APP_ADMIN_HEADER,
  APP_KEYS_REVOKE_ALL_HEADER,
  APP_MANAGE_HEADER,
  APP_REGISTRATION_HEADER,
  BUSINESS_DEVICES_REVOKE_ALL_HEADER,
  BUSINESS_DEVICE_REGISTRATION_HEADER,
  appManageRequestHash,
  buildBindingText,
  buildDeviceResetText,
  buildRevocationText,
  decodeSignatureBase64Url,
  isAppWalletSignText,
  isWalletSignText,
  parseAppAdminText,
  parseAppKeysRevokeAllText,
  parseAppManageText,
  parseAppRegistrationText,
  parseBindingText,
  parseBusinessDeviceRegistrationText,
  parseBusinessDevicesRevokeAllText,
  parseDeviceResetText,
  parseManageDevicesListText,
  parseRevocationText,
  parseWalletSigninMessage,
  walletSignHeaderOf,
  type AppManageMutation,
  type BindingInput,
  type DeviceResetFields,
  type RevocationInput,
} from "@gram/protocol";
import { parseAccountId } from "../lib/account.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId, walletSigninDomain } from "../lib/config.js";
import { normalizeWalletSignature } from "../lib/signature.js";
import { signaturesFromMap } from "../lib/wallet-verify.js";
import type { WalletConnector, WalletSessionState, WalletSignOptions } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";
import { isFramedWindow } from "../lib/framed-window.js";
import { guardConnectorIframeAutoConnect, installHashPackLibraryGuard } from "../lib/hashpack-library-guard.js";

type PairingRecord = {
  topic: string;
  expiry?: number;
  active?: boolean;
};

type SessionRecord = {
  topic: string;
  pairingTopic?: string;
  expiry?: number;
  namespaces?: { hedera?: { accounts?: string[] } };
};

type RelayerLike = {
  connected?: boolean;
  transportOpen?: () => Promise<void>;
  restartTransport?: () => Promise<void>;
};

type SignClientLike = {
  core?: {
    pairing?: {
      getPairings?: () => PairingRecord[];
      disconnect?: (params: { topic: string }) => Promise<void>;
      pairings?: { delete?: (topic: string, reason: { code: number; message: string }) => Promise<void> };
    };
    relayer?: RelayerLike;
  };
  ping?: (params: { topic: string }) => Promise<void>;
  extend?: (params: { topic: string }) => Promise<void>;
  on?: (event: string, listener: (payload: { topic?: string }) => void) => void;
  session?: {
    getAll?: () => SessionRecord[];
    delete?: (topic: string, reason: { code: number; message: string }) => Promise<void>;
  };
};

type ConnectorHandle = {
  openModal(pairingTopic?: string, throwErrorOnReject?: boolean): Promise<unknown>;
  connectExtension?(extensionId: string, pairingTopic?: string): Promise<unknown>;
  extensions?: Array<{ id: string; available?: boolean; availableInIframe?: boolean }>;
  connectURI?(pairingTopic?: string): Promise<{ uri?: string; approval: () => Promise<unknown>; topic?: string }>;
  onSessionConnected?(session: unknown): Promise<void>;
  disconnectAll(): Promise<void>;
  walletConnectClient?: SignClientLike;
  walletConnectModal?: { closeModal?: () => void };
  signers: Array<{
    topic?: string;
    getAccountId(): { toString(): string };
    getLedgerId?: () => { toString(): string };
    signMessage?(params: { message: string }): Promise<{ signatureMap?: string } | string>;
  }>;
  signMessage(params: { signerAccountId: string; message: string }): Promise<{ signatureMap?: string } | string>;
  signAndExecuteTransaction(params: {
    signerAccountId: string;
    transactionList: string;
  }): Promise<{ transactionId?: string }>;
};

/** Generous window so a user approving in HashPack on iPhone is not cut off early. */
export const WALLET_CONNECT_TIMEOUT_MS = 120_000;
/** After returning from HashPack, give the reopened relay time to deliver the approval. */
export const WALLET_CONNECT_RETURN_GRACE_MS = 8_000;
/** Upper bound on best-effort stale-pairing cleanup so it can never block a new pairing. */
const STALE_CLEANUP_BUDGET_MS = 3_000;
const PER_PAIRING_CLEANUP_MS = 1_500;

export const WALLET_CONNECT_TIMEOUT_MESSAGE =
  "Wallet connection timed out. Return to HashPack or tap Connect wallet to try again.";

let connectorPromise: Promise<ConnectorHandle> | null = null;
let inFlightConnect: Promise<HederaWalletSession> | null = null;
/** Bumped on disconnect so a connect attempt that settles afterwards cannot resurrect the old session. */
let connectGeneration = 0;
/** Set by disconnect: the next connect() must pair fresh instead of reusing a leftover session. */
let forceFreshPairing = false;
/** Account-scoped signing generation. A late signature from a previous account is rejected. */
const signingEpoch = new Map<string, number>();
const goneAccounts = new Set<string>();
let lastFailedRequestAccount: string | null = null;
let sessionEventsBound = false;
type PreparedPairing = { uri: string; approval: () => Promise<unknown>; topic?: string };
let preparedConnect: PreparedPairing | null = null;
let preparingConnect: Promise<void> | null = null;
type InFlightSign = {
  accountId: string;
  message: string;
  epoch: number;
  promise: Promise<{ signatureMapB64url: string; raw: Uint8Array }>;
  reject: (error: Error) => void;
};
const inFlightSigns = new Map<string, InFlightSign>();
const pairingFirstSeen = new Map<string, number>();
let connectHandoffArmed = false;
export type WalletGesturePurpose =
  | "history-backup"
  | "binding"
  | "revocation"
  | "login"
  | "manage-devices"
  | "device-reset"
  | "app-admin"
  | "app-registration"
  | "app-manage"
  | "app-keys-revoke-all"
  | "business-device-registration"
  | "business-devices-revoke-all";

export interface AppWalletSignOptions {
  gesture: { readonly createdAt: number };
  signal?: AbortSignal;
}

export interface AppManageSignOptions extends AppWalletSignOptions {
  mutation: AppManageMutation;
}

type GestureRecord = {
  accountId: string;
  purpose: WalletGesturePurpose;
  createdAt: number;
};

const gestureRecords = new WeakMap<object, GestureRecord>();
const GESTURE_TTL_MS = 5_000;

export { HISTORY_BACKUP_HEADER, HISTORY_BACKUP_PREFIX };
export const WALLET_SIGN_HEADER_MESSAGE =
  "Wallet signatures are limited to a known Gram message header.";
export const HISTORY_BACKUP_TEXT_MESSAGE =
  "History-backup signing accepts only ASCII text that starts with \"gram: history-backup v1\\n\" and has no other gram: line.";

export class HistoryBackupSignError extends Error {
  readonly code = "history_backup_sign_rejected";
  constructor(message = HISTORY_BACKUP_TEXT_MESSAGE) {
    super(message);
    this.name = "HistoryBackupSignError";
  }
}

const PAIRING_NO_EXPIRY_MAX_AGE_MS = 5 * 60_000;
const PAIRING_PENDING_MAX_AGE_MS = 5 * 60_000;
const PAIRING_SEEN_PREFIX = "gram-wc-pairing-seen:";

export class WalletConnectInitError extends Error {
  readonly code = "walletconnect_init_failed";
  constructor(message = "WalletConnect failed to initialize. Check your connection and tap Connect wallet to try again.") {
    super(message);
    this.name = "WalletConnectInitError";
  }
}

export const WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE =
  "The wallet account changed before the signature arrived. Sign again with the current account.";
export const WALLET_SIGN_NON_ASCII_MESSAGE =
  "Gram signs printable ASCII messages of at most 4096 bytes. This request was rejected.";
export const WALLET_SIGN_TYPED_ONLY_MESSAGE =
  "WalletConnect signs only through typed domain methods.";
export const SIGN_REQUIRES_USER_GESTURE_MESSAGE =
  "Wallet signatures must start from a user tap. Background code must not call signMessage.";
export const PENDING_PAIRING_STORAGE_KEY = "gram-wc-pending-pairing";
/**
 * Persisted logout marker. WalletConnect keeps sessions in IndexedDB, where deletes are
 * asynchronous, so a reload right after logout could otherwise restore the logged-out
 * session before the delete lands. restore() refuses to restore while this is set; the
 * next successful connect() clears it.
 */
const LOGGED_OUT_MARKER_KEY = "gram-wc-logged-out";

function markLoggedOut(): void {
  try {
    localStorage.setItem(LOGGED_OUT_MARKER_KEY, "1");
  } catch {
    // Storage unavailable: fall back to the in-memory/session cleanup below.
  }
}

function clearLoggedOutMarker(): void {
  try {
    localStorage.removeItem(LOGGED_OUT_MARKER_KEY);
  } catch {
    // ignore
  }
}

function isMarkedLoggedOut(): boolean {
  try {
    return localStorage.getItem(LOGGED_OUT_MARKER_KEY) === "1";
  } catch {
    return false;
  }
}
/** Upper bound on disconnectAll so a stuck relay can never block logout. */
const DISCONNECT_BUDGET_MS = 3_000;

export const GRAM_APP_ORIGIN = "https://app.usegram.app";
/** Absolute HTTPS PNG. HashPack and the WalletConnect modal cannot reliably render a .ico here. */
export const GRAM_WALLETCONNECT_ICON = "https://app.usegram.app/icon-512-v2.png";

/**
 * WalletConnect dApp metadata shown by HashPack on pairing and on every sign request.
 * `url` is the page origin when it is a real http(s) origin (WalletConnect itself rewrites a
 * mismatched host to the page origin), otherwise the production origin. Icons are always
 * absolute production PNG URLs so a restored or stale pairing still resolves them.
 */
export function gramWalletConnectMetadata(
  origin: string | undefined = typeof window === "undefined" ? undefined : window.location?.origin,
): { name: string; description: string; url: string; icons: string[] } {
  const url = origin && /^https?:\/\/[^/]+/.test(origin) ? origin.replace(/\/$/, "") : GRAM_APP_ORIGIN;
  return {
    name: "Gram",
    description: "Wallet-to-wallet chat on Hedera mainnet",
    url,
    icons: [GRAM_WALLETCONNECT_ICON],
  };
}

async function loadConnector(projectId: string): Promise<ConnectorHandle> {
  if (!connectorPromise) {
    const pending = (async () => {
      await import("../polyfills.js");
      installHashPackLibraryGuard();
      const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] =
        await Promise.all([
          import("@hashgraph/hedera-wallet-connect"),
          import("@hiero-ledger/sdk"),
        ]);
      const metadata = gramWalletConnectMetadata();
      const connector = new DAppConnector(
        metadata,
        LedgerId.MAINNET,
        projectId,
        Object.values(HederaJsonRpcMethod),
        [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
        [HederaChainId.Mainnet],
      );
      guardConnectorIframeAutoConnect(connector);
      await connector.init({ logger: "error" });
      // DAppConnector.init swallows its own errors; a missing client means init failed.
      activeConnector = connector as unknown as ConnectorHandle;
      if (!(connector as unknown as ConnectorHandle).walletConnectClient) {
        throw new WalletConnectInitError();
      }
      const handle = connector as unknown as ConnectorHandle;
      keepMainnetSigners(handle);
      bindSessionLifecycle(handle);
      extendSessionsNearExpiry(handle);
      return handle;
    })();
    connectorPromise = pending;
    pending.catch(() => {
      if (connectorPromise === pending) connectorPromise = null;
    });
  }
  return connectorPromise;
}

/** Test hook: drop cached connector and in-flight connect state. */
export function resetWalletConnectStateForTests(): void {
  connectorPromise = null;
  inFlightConnect = null;
  connectGeneration = 0;
  forceFreshPairing = false;
  signingEpoch.clear();
  goneAccounts.clear();
  lastFailedRequestAccount = null;
  sessionEventsBound = false;
  preparedConnect = null;
  preparingConnect = null;
  inFlightSigns.clear();
  pairingFirstSeen.clear();
  connectHandoffArmed = false;
  activeConnector = null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

function readPendingPairingTopic(): string | null {
  try {
    return sessionStorage.getItem(PENDING_PAIRING_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writePendingPairingTopic(topic: string | null): void {
  try {
    if (topic) sessionStorage.setItem(PENDING_PAIRING_STORAGE_KEY, topic);
    else sessionStorage.removeItem(PENDING_PAIRING_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function pairingExpiryMs(pairing: PairingRecord): number | null {
  if (!pairing.expiry) return null;
  return pairing.expiry > 1e12 ? pairing.expiry : pairing.expiry * 1000;
}

function pairingSeenAt(topic: string, now: number): number {
  const cached = pairingFirstSeen.get(topic);
  if (cached) return cached;
  try {
    const raw = sessionStorage.getItem(PAIRING_SEEN_PREFIX + topic);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed > 0) {
      pairingFirstSeen.set(topic, parsed);
      return parsed;
    }
  } catch {
    // ignore
  }
  pairingFirstSeen.set(topic, now);
  try {
    sessionStorage.setItem(PAIRING_SEEN_PREFIX + topic, String(now));
  } catch {
    // ignore
  }
  return now;
}

function pairingExpiryPassed(pairing: PairingRecord, now = Date.now()): boolean {
  const expiry = pairingExpiryMs(pairing);
  return expiry !== null && expiry <= now;
}

function pairingIsExpired(pairing: PairingRecord, now = Date.now()): boolean {
  if (pairingExpiryPassed(pairing, now)) return true;
  if (pairingExpiryMs(pairing) !== null) return false;
  const seen = pairingSeenAt(pairing.topic, now);
  return now - seen > PAIRING_NO_EXPIRY_MAX_AGE_MS;
}

function sessionIsExpired(session: { expiry?: number }, now = Date.now()): boolean {
  return Boolean(session.expiry && session.expiry * 1000 <= now);
}

function sessionMatchesAccount(session: SessionRecord | PeerSession, accountId: string): boolean {
  const expected = hip30SignerAccountId(accountId);
  const accounts = session.namespaces?.hedera?.accounts;
  if (!accounts || accounts.length === 0) return false;
  return accounts.some((raw) => raw === expected);
}

function keepMainnetSigners(connector: ConnectorHandle): void {
  try {
    const sessions = (connector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[];
    if (sessions.length === 0) return;
    const mainnetTopics = new Set(
      sessions
        .filter((session) => {
          const accounts = session.namespaces?.hedera?.accounts ?? [];
          if (accounts.length === 0) return false;
          return accounts.some((raw) => {
            const parsed = parseSignerAccountId(raw);
            return parsed.ok && raw === hip30SignerAccountId(parsed.accountId);
          });
        })
        .map((session) => session.topic),
    );
    const next = (connector.signers ?? []).filter((signer) => {
      if (signer.topic && !mainnetTopics.has(signer.topic)) return false;
      const ledger = signer.getLedgerId?.()?.toString?.();
      if (ledger && ledger !== "mainnet") return false;
      return true;
    });
    if (next.length !== connector.signers.length) connector.signers = next;
  } catch {
    // Best-effort: a restore still proceeds with the library's signer list.
  }
}

function dropSessionTopic(connector: ConnectorHandle, topic: string): void {
  try {
    connector.signers = (connector.signers ?? []).filter((signer) => signer.topic !== topic);
  } catch {
    // ignore
  }
  const sessions = (connector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[];
  const gone = sessions.find((session) => session.topic === topic);
  for (const raw of gone?.namespaces?.hedera?.accounts ?? []) {
    const parsed = parseSignerAccountId(raw);
    if (parsed.ok) goneAccounts.add(parsed.accountId);
  }
}

function bindSessionLifecycle(connector: ConnectorHandle): void {
  const client = connector.walletConnectClient;
  if (!client?.on || sessionEventsBound) return;
  sessionEventsBound = true;
  const onGone = (payload: { topic?: string }) => {
    if (!payload?.topic) return;
    dropSessionTopic(connector, payload.topic);
  };
  try {
    client.on("session_delete", onGone);
    client.on("session_expire", onGone);
  } catch {
    sessionEventsBound = false;
  }
}

const SESSION_EXTEND_WITHIN_SEC = 24 * 60 * 60;

function extendSessionsNearExpiry(connector: ConnectorHandle): void {
  const client = connector.walletConnectClient;
  if (!client?.extend) return;
  const nowSec = Math.floor(Date.now() / 1000);
  for (const session of (client.session?.getAll?.() ?? []) as PeerSession[]) {
    if (!session?.topic || !session.expiry) continue;
    if (session.expiry <= nowSec) continue;
    if (session.expiry - nowSec > SESSION_EXTEND_WITHIN_SEC) continue;
    void Promise.resolve()
      .then(() => client.extend?.({ topic: session.topic }))
      .catch(() => undefined);
  }
}

/**
 * Remove only expired pairings, or duplicate pairings that do not back a live
 * session. A pairing that is still pending approval is kept, even when it has
 * no session yet. Every step is best-effort: cleanup failures never block pairing.
 */
export async function cleanupStalePairings(connector: ConnectorHandle): Promise<string[]> {
  const removed: string[] = [];
  try {
    const client = connector.walletConnectClient;
    const pairing = client?.core?.pairing;
    if (!pairing?.getPairings) return removed;
    let livePairingTopics = new Set<string>();
    try {
      const sessions = client?.session?.getAll?.() ?? [];
      livePairingTopics = new Set(
        sessions
          .filter((session) => !sessionIsExpired(session))
          .map((s) => s.pairingTopic)
          .filter((t): t is string => Boolean(t)),
      );
    } catch {
      // Treat as no live sessions.
    }
    const now = Date.now();
    const pendingTopics = new Set<string>();
    const storedPending = readPendingPairingTopic();
    if (storedPending) pendingTopics.add(storedPending);
    if (preparedConnect?.topic) pendingTopics.add(preparedConnect.topic);
    const seenLive = new Set<string>();
    const stale = pairing.getPairings().filter((p) => {
      if (!p?.topic) return false;
      if (livePairingTopics.has(p.topic)) {
        if (seenLive.has(p.topic)) return true;
        seenLive.add(p.topic);
        return false;
      }
      if (pendingTopics.has(p.topic)) {
        const seen = pairingSeenAt(p.topic, now);
        if (now - seen <= PAIRING_PENDING_MAX_AGE_MS && !pairingExpiryPassed(p, now)) return false;
        if (readPendingPairingTopic() === p.topic) writePendingPairingTopic(null);
        if (preparedConnect?.topic === p.topic) preparedConnect = null;
        return true;
      }
      if (pairingIsExpired(p, now)) return true;
      // Unexpired pairing with no session is still pending approval.
      return false;
    });
    await withTimeout(
      Promise.all(
        stale.map(async (p) => {
          let disconnected = false;
          if (pairing.disconnect) {
            const result = await withTimeout(
              pairing.disconnect({ topic: p.topic }).then(() => "ok" as const),
              PER_PAIRING_CLEANUP_MS,
            );
            disconnected = result === "ok";
          }
          if (!disconnected && pairing.pairings?.delete) {
            // Relay unreachable: drop the pairing from local storage directly.
            await withTimeout(
              pairing.pairings.delete(p.topic, { code: 6000, message: "User disconnected." }),
              PER_PAIRING_CLEANUP_MS,
            );
          }
          removed.push(p.topic);
        }),
      ),
      STALE_CLEANUP_BUDGET_MS,
    );
  } catch {
    // Never block pairing on cleanup errors.
  }
  return removed;
}

/** Reopen the WalletConnect relay socket if iOS suspended it while the page was backgrounded. */
export async function nudgeRelayTransport(connector: ConnectorHandle): Promise<boolean> {
  try {
    const relayer = connector.walletConnectClient?.core?.relayer;
    if (!relayer) return false;
    if (relayer.connected) return false;
    if (typeof relayer.transportOpen === "function") {
      await withTimeout(Promise.resolve().then(() => relayer.transportOpen?.()), 5_000);
      if (relayer.connected) return true;
    }
    if (typeof relayer.restartTransport === "function") {
      await withTimeout(Promise.resolve().then(() => relayer.restartTransport?.()), 5_000);
    }
    return true;
  } catch {
    return false;
  }
}

function closeModalQuietly(connector: ConnectorHandle): void {
  try {
    connector.walletConnectModal?.closeModal?.();
  } catch {
    // ignore
  }
}

/**
 * Wait for the wallet approval with a generous timeout that accounts for iOS
 * background/foreground app switches. Rejects with WALLET_CONNECT_TIMEOUT_MESSAGE.
 */
function awaitApproval(
  connector: ConnectorHandle,
  approval: Promise<unknown>,
  timeoutMs: number,
  graceMs: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const hasDocument = typeof document !== "undefined";
    let settled = false;
    let expired = false;
    let wasHidden = false;
    let lastVisibleAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (hasDocument) document.removeEventListener("visibilitychange", onVisibility);
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("focus", onPageShow);
      }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(onDeadline, Math.max(0, ms));
    };
    function onDeadline() {
      expired = true;
      if (hasDocument && document.visibilityState === "hidden") return; // decide when the user returns
      if (wasHidden) {
        const sinceVisible = Date.now() - lastVisibleAt;
        if (sinceVisible < graceMs) {
          schedule(graceMs - sinceVisible);
          return;
        }
      }
      closeModalQuietly(connector);
      finish(new Error(WALLET_CONNECT_TIMEOUT_MESSAGE));
    }
    const onReturn = () => {
      if (hasDocument && document.visibilityState !== "visible") return;
      lastVisibleAt = Date.now();
      wasHidden = true;
      void nudgeRelayTransport(connector);
      if (expired) schedule(graceMs);
    };
    function onVisibility() {
      if (document.visibilityState === "hidden") {
        wasHidden = true;
        return;
      }
      onReturn();
    }
    function onPageShow() {
      onReturn();
    }

    if (hasDocument) document.addEventListener("visibilitychange", onVisibility);
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("focus", onPageShow);
    }
    schedule(timeoutMs);

    approval.then(
      () => finish(),
      (cause: unknown) => {
        if (expired) {
          finish(new Error(WALLET_CONNECT_TIMEOUT_MESSAGE));
          return;
        }
        finish(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}

/** HIP-30 / §4.2: accept only `hedera:mainnet:0.0.x` or a bare mainnet `0.0.x`. */
export function parseSignerAccountId(raw: string): { ok: true; accountId: string } | { ok: false; message: string } {
  const value = raw.trim();
  const hip30 = /^hedera:([a-z0-9]+):(.+)$/.exec(value);
  if (hip30) {
    const network = hip30[1];
    const account = hip30[2] ?? "";
    if (network !== "mainnet") {
      return { ok: false, message: "Gram runs on Hedera mainnet. This wallet session is on another network." };
    }
    const parsed = parseAccountId(account);
    return parsed.ok ? { ok: true, accountId: parsed.accountId } : { ok: false, message: parsed.message };
  }
  const parsed = parseAccountId(value);
  return parsed.ok ? { ok: true, accountId: parsed.accountId } : { ok: false, message: parsed.message };
}

export function hip30SignerAccountId(accountId: string): string {
  return `hedera:mainnet:${accountId}`;
}

/**
 * Pull the wallet-native signature string out of whatever shape the wallet returned:
 * a bare string, { signatureMap }, { signature }, { result: ... } wrappers, byte arrays,
 * or { type: "Buffer", data: number[] }. Returns null when no signature string is found.
 */
export function extractWalletSignature(result: unknown, depth = 0): string | null {
  if (typeof result === "string") return result.trim().length > 0 ? result : null;
  if (depth > 3 || result === null || typeof result !== "object") return null;
  if (result instanceof Uint8Array) {
    let binary = "";
    for (const byte of result) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  if (Array.isArray(result)) {
    if (result.length > 0 && result.every((n) => typeof n === "number")) {
      return extractWalletSignature(Uint8Array.from(result as number[]), depth + 1);
    }
    return null;
  }
  const obj = result as Record<string, unknown>;
  if (obj.type === "Buffer" && Array.isArray(obj.data)) {
    return extractWalletSignature(obj.data, depth + 1);
  }
  for (const key of ["signatureMap", "signatureMapB64", "signature", "sig", "result", "data"]) {
    if (key in obj) {
      const found = extractWalletSignature(obj[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Reopen a suspended WalletConnect relay socket whenever the page returns to the foreground. */
function watchRelayResumeWhileSigning(connector: ConnectorHandle): () => void {
  const hasDocument = typeof document !== "undefined";
  const hasWindow = typeof window !== "undefined";
  const onReturn = () => {
    if (hasDocument && document.visibilityState !== "visible") return;
    void nudgeRelayTransport(connector);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") return;
    onReturn();
  };
  if (hasDocument) document.addEventListener("visibilitychange", onVisibility);
  if (hasWindow) {
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("focus", onReturn);
  }
  return () => {
    if (hasDocument) document.removeEventListener("visibilitychange", onVisibility);
    if (hasWindow) {
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("focus", onReturn);
    }
  };
}

async function recoverLateWalletResult(
  connector: ConnectorHandle,
  request: Promise<unknown>,
  graceMs: number,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  await nudgeRelayTransport(connector);
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (value: { ok: true; value: unknown } | { ok: false }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false }), graceMs);
    request.then(
      (value) => {
        clearTimeout(timer);
        finish({ ok: true, value });
      },
      () => {
        clearTimeout(timer);
        finish({ ok: false });
      },
    );
  });
}

/** Signing gets the same generous window as pairing; the iOS return grace still applies. */
export const WALLET_SIGN_TIMEOUT_MS = 120_000;
export const WALLET_SIGN_TIMEOUT_MESSAGE =
  "HashPack did not respond to the signing request. Open HashPack to check it, then tap Try again.";
export const WALLET_SIGN_REJECTED_MESSAGE =
  "The signing request was rejected in HashPack. Tap Try again when you are ready.";
export const WALLET_SESSION_NOT_READY_MESSAGE =
  "Your HashPack session is not ready yet. Tap Try again, or reconnect your wallet.";

/** Short ping so a stale WalletConnect session is not asked to sign a payment. */
export const WALLET_PING_TIMEOUT_MS = 4_000;
export const WALLET_TX_TIMEOUT_MS = 120_000;
export const WALLET_NOT_RESPONDING_MESSAGE = "Wallet not responding, reopen HashPack";

export class WalletNotRespondingError extends Error {
  readonly code = "wallet_not_responding";
  constructor(message = WALLET_NOT_RESPONDING_MESSAGE) {
    super(message);
    this.name = "WalletNotRespondingError";
  }
}

export function isWalletNotResponding(cause: unknown): boolean {
  if (cause instanceof WalletNotRespondingError) return true;
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  return (
    message === WALLET_NOT_RESPONDING_MESSAGE ||
    /ping request expired|no acknowledgement|wallet not responding/i.test(message)
  );
}

export type WalletPingOutcome = "ack" | "unknown" | "dead";

/**
 * Best-effort WalletConnect ping. HashPack on iOS often ignores ping or answers
 * after several seconds, so a timeout or missing ping method is unknown, not dead.
 * Only an explicit "session gone" reply is treated as dead, and even then the
 * caller may still send the request: ping is never proof of approval.
 */
export async function pingWalletSession(
  connector: ConnectorHandle,
  accountId?: string,
  timeoutMs = WALLET_PING_TIMEOUT_MS,
): Promise<boolean> {
  return (await probeWalletSession(connector, accountId, timeoutMs)) === "ack";
}

export async function probeWalletSession(
  connector: ConnectorHandle,
  accountId?: string,
  timeoutMs = WALLET_PING_TIMEOUT_MS,
): Promise<WalletPingOutcome> {
  const client = connector.walletConnectClient;
  if (!client?.ping) return "unknown";
  const sessions = peerSessions(connector, accountId);
  if (sessions.length === 0) return "unknown";
  let sawUnknown = false;
  for (const session of sessions) {
    const outcome = await new Promise<WalletPingOutcome>((resolve) => {
      const timer = setTimeout(() => resolve("unknown"), timeoutMs);
      Promise.resolve()
        .then(() => client.ping?.({ topic: session.topic }))
        .then(
          () => {
            clearTimeout(timer);
            resolve("ack");
          },
          (cause: unknown) => {
            clearTimeout(timer);
            const message = cause instanceof Error ? cause.message : String(cause ?? "");
            if (/no matching key|session.*not found|unknown topic/i.test(message)) resolve("dead");
            else resolve("unknown");
          },
        );
    });
    if (outcome === "ack") return "ack";
    if (outcome === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "dead";
}

export async function assertWalletSessionAlive(
  connector: ConnectorHandle,
  accountId?: string,
  timeoutMs = WALLET_PING_TIMEOUT_MS,
): Promise<void> {
  await nudgeRelayTransport(connector);
  // Ping is advisory. Unsupported or unanswered ping must not block a send:
  // HashPack can still approve the request after a deep link.
  await probeWalletSession(connector, accountId, timeoutMs);
}

/** Map wallet rejection / timeout / expiry into a clear, actionable message. */
export function describeSignFailure(cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  const code = cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  const withCode = (error: Error) => (code === 4001 || code === 5000 ? Object.assign(error, { code }) : error);
  if (message === WALLET_RECONNECT_MESSAGE) return withCode(new Error(WALLET_RECONNECT_MESSAGE));
  if (message === WALLET_CONNECT_TIMEOUT_MESSAGE) return withCode(new Error(WALLET_SIGN_TIMEOUT_MESSAGE));
  if (code === 4001 || code === 5000) {
    return withCode(new Error(WALLET_SIGN_REJECTED_MESSAGE));
  }
  if (/user rejected|user disapproved|rejected|declined|cancell?ed|USER_REJECT/i.test(message)) {
    return new Error(WALLET_SIGN_REJECTED_MESSAGE);
  }
  if (/expired/i.test(message)) return new Error(WALLET_SIGN_TIMEOUT_MESSAGE);
  return cause instanceof Error ? cause : new Error(message || "Wallet signing failed");
}

export const SIGNER_RESTORE_WAIT_MS = 4_000;

function signerMatchesAccount(
  connector: ConnectorHandle,
  signer: ConnectorHandle["signers"][number],
  accountId: string,
): boolean {
  const raw = signer.getAccountId().toString();
  const expected = hip30SignerAccountId(accountId);
  if (raw !== accountId && raw !== expected) return false;
  const ledger = signer.getLedgerId?.()?.toString?.();
  if (ledger && ledger !== "mainnet") return false;
  const sessions = (connector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[];
  if (!signer.topic) return sessions.length === 0 && (raw === expected || raw === accountId);
  const session = sessions.find((item) => item.topic === signer.topic);
  if (!session) return sessions.length === 0;
  if (sessionIsExpired(session)) return false;
  const accounts = session.namespaces?.hedera?.accounts;
  if (!accounts || accounts.length === 0) return false;
  return accounts.includes(expected);
}

function findMatchingSigner(connector: ConnectorHandle, accountId?: string) {
  const signers = connector.signers ?? [];
  if (!accountId) {
    const preferred = readActiveAccountId();
    if (preferred) {
      const match = signers.find((s) => signerMatchesAccount(connector, s, preferred));
      if (match) return match;
    }
    return signers.find((s) => {
      const parsed = parseSignerAccountId(s.getAccountId().toString());
      return parsed.ok && signerMatchesAccount(connector, s, parsed.accountId);
    });
  }
  return signers.find((s) => signerMatchesAccount(connector, s, accountId));
}

function readActiveAccountId(): string | null {
  try {
    const raw = localStorage.getItem("gram-active-account-v1");
    const parsed = raw ? parseAccountId(raw) : null;
    return parsed?.ok ? parsed.accountId : null;
  } catch {
    return null;
  }
}

function clearInFlightSign(accountId: string, reason = WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE): void {
  const pending = inFlightSigns.get(accountId);
  if (!pending) return;
  inFlightSigns.delete(accountId);
  pending.reject(new Error(reason));
}

function bumpSigningEpoch(accountId: string): void {
  signingEpoch.set(accountId, (signingEpoch.get(accountId) ?? 0) + 1);
  clearInFlightSign(accountId);
}

function currentSigningEpoch(accountId: string): number {
  return signingEpoch.get(accountId) ?? 0;
}

async function waitForSigner(
  connector: ConnectorHandle,
  accountId?: string,
  budgetMs = SIGNER_RESTORE_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!findMatchingSigner(connector, accountId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Drop expired sessions and duplicate stale signers for the same account so
 * every request uses a live session belonging to that exact account. Never
 * pings, and never treats a missing pairing record as a dead session.
 */
export async function pruneDeadSessions(
  connector: ConnectorHandle,
  accountId?: string,
): Promise<string[]> {
  const removedTopics: string[] = [];
  const client = connector.walletConnectClient;
  void accountId;
  const allSessions = (client?.session?.getAll?.() ?? []) as PeerSession[];
  if (allSessions.length === 0) return removedTopics;

  const now = Date.now();

  const deadTopics = new Set<string>();
  const liveByAccount = new Map<string, PeerSession[]>();
  for (const item of allSessions) {
    if (!item?.topic) continue;
    const expired = Boolean(item.expiry && item.expiry * 1000 <= now);
    // WalletConnect can drop the pairing record after the session is settled.
    // A missing pairing is not proof the session is dead, especially on HashPack
    // mobile right after the user approved. Only expiry removes a session here.
    if (expired) {
      deadTopics.add(item.topic);
      continue;
    }
    const accounts = item.namespaces?.hedera?.accounts ?? [];
    for (const raw of accounts) {
      const parsed = parseSignerAccountId(raw);
      if (parsed.ok) {
        const list = liveByAccount.get(parsed.accountId) ?? [];
        list.push(item);
        liveByAccount.set(parsed.accountId, list);
      }
    }
  }

  // If multiple live sessions exist for the same account, keep the newest (highest expiry / last).
  for (const [, list] of liveByAccount) {
    if (list.length <= 1) continue;
    const sorted = [...list].sort((a, b) => (a.expiry ?? 0) - (b.expiry ?? 0));
    for (const stale of sorted.slice(0, -1)) deadTopics.add(stale.topic);
  }

  // Login, restore, and signing must never wait on ping or drop a session because
  // HashPack did not answer wc_sessionPing. Ping stays optional and send-only.

  for (const topic of deadTopics) {
    removedTopics.push(topic);
    try {
      await client?.session?.delete?.(topic, { code: 6000, message: "Stale session pruned." });
    } catch {
      // Best-effort local cleanup.
    }
  }

  const liveTopics = new Set(allSessions.map((s) => s.topic).filter((t) => Boolean(t) && !deadTopics.has(t)));
  if (connector.signers && connector.signers.length > 0) {
    const nextSigners = connector.signers.filter((signer) => {
      if (signer.topic && !liveTopics.has(signer.topic)) return false;
      return true;
    });
    if (nextSigners.length !== connector.signers.length) {
      try {
        connector.signers = nextSigners;
      } catch {
        // ignore readonly signers
      }
    }
  }
  return removedTopics;
}

export const HASHPACK_APP_LINK = "https://link.hashpack.app/";
export const HASHPACK_NATIVE_LINK = "hashpack://";

type PeerSession = {
  topic: string;
  pairingTopic?: string;
  expiry?: number;
  namespaces?: { hedera?: { accounts?: string[] } };
  peer?: { metadata?: { redirect?: { native?: string; universal?: string } } };
};

function matchesAccount(raw: string, accountId: string): boolean {
  if (raw === hip30SignerAccountId(accountId) || raw === accountId) return true;
  const parsed = parseSignerAccountId(raw);
  return parsed.ok && parsed.accountId === accountId;
}

function peerSessions(connector: ConnectorHandle | null | undefined, accountId?: string): PeerSession[] {
  try {
    return ((connector?.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[]).filter((item) => {
      if (!item?.topic) return false;
      if (item.expiry && item.expiry * 1000 <= Date.now()) return false;
      const accounts = item.namespaces?.hedera?.accounts;
      if (accountId) {
        if (!accounts || accounts.length === 0) return false;
        if (!accounts.some((a) => a === hip30SignerAccountId(accountId))) return false;
      }
      return true;
    });
  } catch {
    return [];
  }
}

function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1);
}

/** True when the connector holds a live, unexpired WalletConnect session with a signer. */
export function hasLiveWalletSession(
  connector: ConnectorHandle | null | undefined = activeConnector,
  accountId?: string,
): boolean {
  if (!connector || (connector.signers?.length ?? 0) === 0) return false;
  if (accountId && !connector.signers.some((s) => matchesAccount(s.getAccountId().toString(), accountId))) return false;
  if (peerSessions(connector, accountId).length > 0) return true;
  // iOS can restore signers before IndexedDB sessions are readable. A matching
  // signer is enough to keep login going; ping is not consulted here.
  try {
    return (connector.walletConnectClient?.session?.getAll?.() ?? []).length === 0;
  } catch {
    return true;
  }
}

function safeWalletLink(link: unknown): link is string {
  return typeof link === "string" && /^[a-z][a-z0-9+.-]*:/i.test(link) &&
    !/^(javascript|data|vbscript|file|blob):/i.test(link);
}

/**
 * URL that brings the wallet to the foreground. Prefers the wallet redirect in the
 * session peer metadata, then the WalletConnect modal's stored choice, then HashPack.
 */
export function hashPackDeepLink(
  connector: ConnectorHandle | null | undefined = activeConnector,
  accountId?: string,
): string {
  const sessions = peerSessions(connector, accountId);
  let base: string | null = null;
  for (const item of sessions) {
    const redirect = item.peer?.metadata?.redirect;
    const link = isIOS()
      ? redirect?.native || redirect?.universal
      : redirect?.universal || redirect?.native;
    if (safeWalletLink(link)) {
      base = link;
      break;
    }
  }
  if (!base) {
    try {
      const raw = localStorage.getItem("WALLETCONNECT_DEEPLINK_CHOICE");
      const parsed = raw ? (JSON.parse(raw) as { href?: string }) : null;
      if (safeWalletLink(parsed?.href)) base = parsed.href;
    } catch {
      // fall through
    }
  }
  if (!base) {
    // Universal link is the documented HashPack handoff on iOS and Android.
    // hashpack:// is undocumented and is only a fallback if the universal link cannot be used.
    base = HASHPACK_APP_LINK;
  }
  return base;
}

export const HASHPACK_WC_UNIVERSAL_LINK = "https://link.hashpack.app/wc";
export const HASHPACK_WC_NATIVE_LINK = "hashpack://wc";

let activeConnector: ConnectorHandle | null = null;

/**
 * Open HashPack synchronously inside a user gesture. window.location.href hands the
 * custom scheme to the installed app without replacing the PWA page.
 */
function isMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return isIOS() || /Android/i.test(navigator.userAgent || "");
}

function isFramedWallet(): boolean {
  try {
    return typeof window !== "undefined" && isFramedWindow(window);
  } catch {
    return true;
  }
}

export function openHashPackApp(accountId?: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (!isMobileBrowser() || isFramedWallet()) return false;
    window.location.href = hashPackDeepLink(activeConnector, accountId);
    return true;
  } catch {
    return false;
  }
}

function pairingDeepLink(uri: string, accountId?: string): string {
  const encoded = encodeURIComponent(uri);
  const base = hashPackDeepLink(activeConnector, accountId);
  if (base.startsWith("hashpack:")) return `${HASHPACK_WC_NATIVE_LINK}?uri=${encoded}`;
  return `${HASHPACK_WC_UNIVERSAL_LINK}?uri=${encoded}`;
}

/**
 * Open HashPack for a first pairing. Must run synchronously inside the Connect tap.
 * Uses a pairing URI prepared ahead of time when one is ready.
 */
export function openHashPackForConnect(): boolean {
  if (typeof window === "undefined") return false;
  if (connectHandoffArmed) return false;
  try {
    if (!isMobileBrowser() || isFramedWallet()) return false;
    if (hasLiveWalletSession(activeConnector)) return false;
    connectHandoffArmed = true;
    queueMicrotask(() => {
      connectHandoffArmed = false;
    });
    const prepared = preparedConnect;
    window.location.href = prepared ? pairingDeepLink(prepared.uri) : HASHPACK_WC_UNIVERSAL_LINK;
    return Boolean(prepared);
  } catch {
    return false;
  }
}

export function walletSessionIsLive(accountId?: string): boolean {
  // Unknown connector (or a failed restore): offer Reconnect wallet.
  if (!activeConnector) return false;
  return hasLiveWalletSession(activeConnector, accountId);
}

export const WALLET_RECONNECT_MESSAGE =
  "The previous signing request was cancelled to reconnect your wallet.";

function asciiBytesToString(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

function assertWalletSignText(text: string): void {
  if (!isWalletSignText(text)) throw new Error(WALLET_SIGN_NON_ASCII_MESSAGE);
}

function lineParsesAsAppText(line: string): boolean {
  return (
    parseAppAdminText(line) !== null ||
    parseAppManageText(line) !== null ||
    parseAppKeysRevokeAllText(line) !== null ||
    parseBusinessDevicesRevokeAllText(line) !== null ||
    parseAppRegistrationText(line) !== null ||
    parseBusinessDeviceRegistrationText(line) !== null ||
    isAppWalletSignText(line)
  );
}

/** Later lines must not smuggle a JSON app text or another app/business payload. */
function textEmbedsAppPayload(text: string): boolean {
  if (isAppWalletSignText(text)) return true;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (lineParsesAsAppText(line)) return true;
    if (i > 0 && (line.startsWith('["') || line.startsWith("gram: "))) return true;
  }
  return false;
}

function assertHistoryBackupText(text: string): void {
  if (!isWalletSignText(text)) throw new HistoryBackupSignError();
  if (textEmbedsAppPayload(text)) throw new HistoryBackupSignError();
  if (!text.startsWith(HISTORY_BACKUP_PREFIX)) throw new HistoryBackupSignError();
}

function assertNoEmbeddedAppText(text: string, message: string): void {
  if (textEmbedsAppPayload(text)) throw new Error(message);
}

function challengeExpiryMs(expiresAt: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/.exec(expiresAt);
  if (!match) return null;
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7]),
  );
}

function assertChallengeFresh(expiresAt: string): void {
  const expiresMs = challengeExpiryMs(expiresAt);
  if (expiresMs === null || expiresMs <= Date.now()) {
    throw new Error("The wallet challenge has expired.");
  }
}

function assertConfiguredServer(server: string): void {
  if (server !== walletSigninDomain()) {
    throw new Error("The wallet challenge server does not match the configured sign-in domain.");
  }
}

function userActivationIsActive(): boolean {
  if (typeof navigator === "undefined") return false;
  const activation = navigator.userActivation;
  return Boolean(activation && activation.isActive === true);
}

/**
 * Create a single-use gesture token synchronously inside a tap or click handler,
 * before any await. History-backup signing requires this token.
 * Fails closed unless navigator.userActivation.isActive is true.
 */
export function createWalletGesture(
  accountId: string,
  purpose: WalletGesturePurpose,
): { readonly createdAt: number } {
  if (!userActivationIsActive()) throw new Error(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  const gesture = { createdAt: Date.now() };
  gestureRecords.set(gesture, { accountId: parsed.accountId, purpose, createdAt: gesture.createdAt });
  return gesture;
}

function consumeWalletGesture(
  gesture: { readonly createdAt: number } | undefined,
  accountId: string,
  purpose: WalletGesturePurpose,
): void {
  const record = gesture ? gestureRecords.get(gesture) : undefined;
  if (!gesture || !record) throw new Error(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
  gestureRecords.delete(gesture);
  if (record.accountId !== accountId || record.purpose !== purpose) {
    throw new Error(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
  }
  if (Date.now() - record.createdAt > GESTURE_TTL_MS) {
    throw new Error(SIGN_REQUIRES_USER_GESTURE_MESSAGE);
  }
}

function requireAccountMatch(accountId: string, messageAccount: string): void {
  if (messageAccount !== accountId) {
    throw new Error("The wallet message account does not match " + accountId + ".");
  }
}

function rawSignatureFromMap(signatureMapB64url: string): Uint8Array {
  const raw = decodeSignatureBase64Url(signatureMapB64url);
  if (!raw) throw new Error("Wallet returned a signature Gram could not normalize");
  const signatures = signaturesFromMap(raw);
  const first = signatures[0];
  if (first && first.length > 0) return first;
  return raw;
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function waitForAbort(signal?: AbortSignal): Promise<never> | null {
  if (!signal) return null;
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(abortError(signal));
      return;
    }
    signal.addEventListener("abort", () => reject(abortError(signal)), { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
  }
}

async function requestHederaSignature(
  connector: ConnectorHandle,
  accountId: string,
  message: string,
  options?: WalletSignOptions,
): Promise<{ signatureMapB64url: string; raw: Uint8Array }> {
  throwIfAborted(options?.signal);
  assertWalletSignText(message);

  const existing = inFlightSigns.get(accountId);
  if (existing) {
    // Try again while HashPack still holds the request: do not send a second one.
    openHashPackApp(accountId);
    const abortWait = waitForAbort(options?.signal);
    const settled = abortWait ? await Promise.race([existing.promise, abortWait]) : await existing.promise;
    if (existing.message === message && existing.epoch === currentSigningEpoch(accountId)) {
      return settled;
    }
    throw new Error(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
  }

  const epoch = currentSigningEpoch(accountId);
  const signerAccountId = hip30SignerAccountId(accountId);
  let rejectTracked: (error: Error) => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    rejectTracked = reject;
  });
  const work = (async () => {
    const stopWatching = watchRelayResumeWhileSigning(connector);
    let result: unknown;
    try {
      await nudgeRelayTransport(connector);
      await pruneDeadSessions(connector, accountId);
      await waitForSigner(connector, accountId);
      if (!findMatchingSigner(connector, accountId)) {
        throw new Error(WALLET_SESSION_NOT_READY_MESSAGE);
      }
      if (currentSigningEpoch(accountId) !== epoch) {
        throw new Error(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
      }
      const request = Promise.resolve().then(() =>
        connector.signMessage({
          signerAccountId,
          message,
        }),
      );
      request.catch(() => undefined);
      const abortWait = waitForAbort(options?.signal);
      try {
        const approval = awaitApproval(connector, request, WALLET_SIGN_TIMEOUT_MS, WALLET_CONNECT_RETURN_GRACE_MS);
        await Promise.race(abortWait ? [approval, cancelled, abortWait] : [approval, cancelled]);
        result = await Promise.race(abortWait ? [request, cancelled, abortWait] : [request, cancelled]);
      } catch (cause) {
        if (options?.signal?.aborted) throw abortError(options.signal);
        if (cause instanceof Error && cause.message === WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE) throw cause;
        const recovered = await recoverLateWalletResult(connector, request, WALLET_CONNECT_RETURN_GRACE_MS);
        if (recovered.ok) result = recovered.value;
        else throw cause;
      }
      if (currentSigningEpoch(accountId) !== epoch) {
        throw new Error(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
      }
      if (!findMatchingSigner(connector, accountId)) {
        throw new Error(WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE);
      }
    } catch (cause) {
      lastFailedRequestAccount = accountId;
      if (cause instanceof Error && (cause.message === WALLET_SIGN_ACCOUNT_CHANGED_MESSAGE || cause.name === "AbortError")) {
        throw cause;
      }
      throw describeSignFailure(cause);
    } finally {
      stopWatching();
    }
    const native = extractWalletSignature(result);
    const signatureMapB64url = native ? normalizeWalletSignature(native) : null;
    if (!signatureMapB64url) throw new Error("Wallet returned a signature Gram could not normalize");
    return { signatureMapB64url, raw: rawSignatureFromMap(signatureMapB64url) };
  })();

  const tracked: InFlightSign = { accountId, message, epoch, promise: work, reject: rejectTracked };
  inFlightSigns.set(accountId, tracked);
  work.catch(() => undefined);
  try {
    return await work;
  } finally {
    if (inFlightSigns.get(accountId) === tracked) inFlightSigns.delete(accountId);
  }
}

async function ensureConnector(): Promise<ConnectorHandle> {
  const projectId = reownProjectId();
  if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
  return loadConnector(projectId);
}

/**
 * Sign the server-built login string verbatim through hedera_signMessage.
 * Does not ping or prune. Returns the SignatureMap the server verifies.
 */
export async function signLoginMessage(
  accountId: string,
  messageString: string,
  options: WalletSignOptions = {},
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  if (isAppWalletSignText(messageString) || walletSignHeaderOf(messageString) !== "gram: sign in and link device") {
    throw new Error("Wallet sign-in requires the canonical v2 challenge message.");
  }
  assertNoEmbeddedAppText(messageString, "Wallet sign-in requires the canonical v2 challenge message.");
  const fields = parseWalletSigninMessage(messageString);
  if (!fields) throw new Error("Wallet sign-in requires the canonical v2 challenge message.");
  assertConfiguredServer(fields.domain);
  requireAccountMatch(parsed.accountId, fields.account);
  const bytes = new TextEncoder().encode(messageString);
  const signed = await signMessageInternal(parsed.accountId, bytes, options);
  return { signatureMapB64url: signed.signatureMapB64url };
}

export async function signBinding(
  accountId: string,
  input: BindingInput,
  options: WalletSignOptions = {},
): Promise<{ signatureMapB64url: string; text: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  requireAccountMatch(parsed.accountId, input.account);
  const text = buildBindingText(input);
  if (!parseBindingText(text)) throw new Error("Device binding text is not canonical.");
  assertNoEmbeddedAppText(text, "Device binding text is not canonical.");
  const signed = await signMessageInternal(parsed.accountId, new TextEncoder().encode(text), options);
  return { signatureMapB64url: signed.signatureMapB64url, text };
}

export async function signRevocation(
  accountId: string,
  input: RevocationInput,
  options: WalletSignOptions = {},
): Promise<{ signatureMapB64url: string; text: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  requireAccountMatch(parsed.accountId, input.account);
  const text = buildRevocationText(input);
  if (!parseRevocationText(text)) throw new Error("Device revocation text is not canonical.");
  assertNoEmbeddedAppText(text, "Device revocation text is not canonical.");
  const signed = await signMessageInternal(parsed.accountId, new TextEncoder().encode(text), options);
  return { signatureMapB64url: signed.signatureMapB64url, text };
}

export async function signManageDevices(
  accountId: string,
  messageString: string,
  options: WalletSignOptions = {},
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  assertNoEmbeddedAppText(messageString, "Device management requires a canonical challenge message.");
  const list = parseManageDevicesListText(messageString);
  const revoke = parseRevocationText(messageString);
  if (!list && !revoke) throw new Error("Device management requires a canonical challenge message.");
  requireAccountMatch(parsed.accountId, list?.account ?? revoke!.account);
  const signed = await signMessageInternal(parsed.accountId, new TextEncoder().encode(messageString), options);
  return { signatureMapB64url: signed.signatureMapB64url };
}

export async function signDeviceReset(
  accountId: string,
  input: DeviceResetFields,
  options: WalletSignOptions = {},
): Promise<{ signatureMapB64url: string; text: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  requireAccountMatch(parsed.accountId, input.account);
  const text = buildDeviceResetText(input);
  if (!parseDeviceResetText(text)) throw new Error("Device reset text is not canonical.");
  const signed = await signMessageInternal(parsed.accountId, new TextEncoder().encode(text), options);
  return { signatureMapB64url: signed.signatureMapB64url, text };
}

/**
 * Sign history-backup unlock text and return the raw signer signature.
 * The crypto package owns the text; this adapter only checks that it is ASCII,
 * starts with exactly "gram: history-backup v1\n", and has no other line
 * starting with "gram: ". Anything else is rejected before a wallet request.
 * Create `gesture` with `createWalletGesture()` synchronously inside the tap
 * handler, before any await. Each token allows exactly one sign.
 * Never call this from background work, timers, restore, or effects.
 */
export async function signHistoryBackupMessage(
  accountId: string,
  gesture: { readonly createdAt: number },
  text: string,
  options: WalletSignOptions = {},
): Promise<Uint8Array> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(gesture, parsed.accountId, "history-backup");
  assertHistoryBackupText(text);
  const bytes = new TextEncoder().encode(text);
  const signed = await signMessageInternal(parsed.accountId, bytes, options);
  return signed.raw;
}

async function signParsedAppText(
  accountId: string,
  text: string,
  options: AppWalletSignOptions | undefined,
): Promise<{ signatureMapB64url: string }> {
  const signed = await signMessageInternal(accountId, new TextEncoder().encode(text), {
    signal: options?.signal,
  });
  return { signatureMapB64url: signed.signatureMapB64url };
}

/** Sign an app admin approve, reject, or suspend challenge. */
export async function signAppAdmin(
  accountId: string,
  text: string,
  options: AppWalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "app-admin");
  if (walletSignHeaderOf(text) !== APP_ADMIN_HEADER) {
    throw new Error("App admin signing requires the canonical gram/app/admin/v1 challenge.");
  }
  const fields = parseAppAdminText(text);
  if (!fields) throw new Error("App admin signing requires the canonical gram/app/admin/v1 challenge.");
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  return signParsedAppText(parsed.accountId, text, options);
}

/** Sign a new-app registration challenge. The account line must match `accountId`. */
export async function signAppRegistration(
  accountId: string,
  text: string,
  options: AppWalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "app-registration");
  if (walletSignHeaderOf(text) !== APP_REGISTRATION_HEADER) {
    throw new Error("App registration signing requires the canonical 10-line registration text.");
  }
  const fields = parseAppRegistrationText(text);
  if (!fields) throw new Error("App registration signing requires the canonical 10-line registration text.");
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  requireAccountMatch(parsed.accountId, fields.account);
  return signParsedAppText(parsed.accountId, text, options);
}

/**
 * Sign an owner manage challenge. `mutation` is required and requestHash is
 * recomputed from it for every action.
 */
export async function signAppManage(
  accountId: string,
  text: string,
  options: AppManageSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "app-manage");
  if (walletSignHeaderOf(text) !== APP_MANAGE_HEADER) {
    throw new Error("App manage signing requires the canonical gram/app/manage/v1 challenge.");
  }
  const fields = parseAppManageText(text);
  if (!fields) throw new Error("App manage signing requires the canonical gram/app/manage/v1 challenge.");
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  if (!options?.mutation || options.mutation.action !== fields.action || appManageRequestHash(options.mutation) !== fields.requestHash) {
    throw new Error("App manage requestHash does not match the mutation.");
  }
  return signParsedAppText(parsed.accountId, text, options);
}

/** Sign an owner key revoke-all challenge. The owner account must match `accountId`. */
export async function signAppKeysRevokeAll(
  accountId: string,
  text: string,
  options: AppWalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "app-keys-revoke-all");
  if (walletSignHeaderOf(text) !== APP_KEYS_REVOKE_ALL_HEADER) {
    throw new Error("App key revoke-all signing requires the canonical gram/app/keys/revoke-all/v1 challenge.");
  }
  const fields = parseAppKeysRevokeAllText(text);
  if (!fields) throw new Error("App key revoke-all signing requires the canonical gram/app/keys/revoke-all/v1 challenge.");
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  requireAccountMatch(parsed.accountId, fields.ownerAccount);
  return signParsedAppText(parsed.accountId, text, options);
}

/** Sign a business server device registration challenge. */
export async function signBusinessDeviceRegistration(
  accountId: string,
  text: string,
  options: AppWalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "business-device-registration");
  if (walletSignHeaderOf(text) !== BUSINESS_DEVICE_REGISTRATION_HEADER) {
    throw new Error("Business device registration requires the canonical business binding text.");
  }
  const fields = parseBusinessDeviceRegistrationText(text);
  if (!fields) throw new Error("Business device registration requires the canonical business binding text.");
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  requireAccountMatch(parsed.accountId, fields.account);
  return signParsedAppText(parsed.accountId, text, options);
}

/** Sign a business-devices revoke-all challenge. The owner account must match `accountId`. */
export async function signBusinessDevicesRevokeAll(
  accountId: string,
  text: string,
  options: AppWalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  consumeWalletGesture(options?.gesture, parsed.accountId, "business-devices-revoke-all");
  if (walletSignHeaderOf(text) !== BUSINESS_DEVICES_REVOKE_ALL_HEADER) {
    throw new Error("Business device revoke-all requires the canonical gram/business-devices/revoke-all/v1 challenge.");
  }
  const fields = parseBusinessDevicesRevokeAllText(text);
  if (!fields) {
    throw new Error("Business device revoke-all requires the canonical gram/business-devices/revoke-all/v1 challenge.");
  }
  assertConfiguredServer(fields.server);
  assertChallengeFresh(fields.expiresAt);
  requireAccountMatch(parsed.accountId, fields.ownerAccount);
  return signParsedAppText(parsed.accountId, text, options);
}

async function signMessageInternal(
  accountId: string,
  bytes: Uint8Array,
  options: WalletSignOptions,
): Promise<{ signatureMapB64url: string; raw: Uint8Array }> {
  // Deep link must fire before any await so iOS still treats it as the tap.
  openHashPackApp(accountId);
  throwIfAborted(options.signal);
  assertWalletSignText(asciiBytesToString(bytes));
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) throw new Error(parsed.message);
  const connector = activeConnector ?? (await ensureConnector());
  return requestHederaSignature(connector, parsed.accountId, asciiBytesToString(bytes), options);
}

export function sessionState(accountId: string): WalletSessionState {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) return "gone";
  if (goneAccounts.has(parsed.accountId) && !hasLiveWalletSession(activeConnector, parsed.accountId)) {
    return "gone";
  }
  if (!activeConnector) return "unknown";
  const sessions = peerSessions(activeConnector, parsed.accountId);
  const signer = findMatchingSigner(activeConnector, parsed.accountId);
  if (sessions.length > 0 && signer) return "live";
  if (sessions.length > 0 || signer) return "unknown";
  const all = (activeConnector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[];
  const expired = all.some((session) => sessionMatchesAccount(session, parsed.accountId) && sessionIsExpired(session));
  if (expired) return "gone";
  return "unknown";
}

/**
 * Ping may only decide whether to offer Reconnect, and only after the page is
 * visible and a request for this account has already failed. It never gates
 * connect, restore, signing, or payments.
 */
export async function shouldOfferReconnect(accountId: string): Promise<boolean> {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  if (lastFailedRequestAccount !== accountId) return false;
  if (!activeConnector) return true;
  if (sessionState(accountId) === "live") {
    const ping = await probeWalletSession(activeConnector, accountId);
    return ping !== "ack";
  }
  return sessionState(accountId) !== "live";
}

function sessionFromConnector(connector: ConnectorHandle, accountId: string): HederaWalletSession {
  const signerAccountId = hip30SignerAccountId(accountId);
  return {
    accountId,
    network: "mainnet",
    walletName: "Hedera wallet",
    async signMessage() {
      throw new Error(WALLET_SIGN_TYPED_ONLY_MESSAGE);
    },
    signBinding: (input: BindingInput, options?: WalletSignOptions) => signBinding(accountId, input, options),
    signRevocation: (input: RevocationInput, options?: WalletSignOptions) => signRevocation(accountId, input, options),
    signLogin: (messageString: string, options?: WalletSignOptions) => signLoginMessage(accountId, messageString, options),
    signManageDevices: (messageString: string, options?: WalletSignOptions) =>
      signManageDevices(accountId, messageString, options),
    signDeviceReset: (input: DeviceResetFields, options?: WalletSignOptions) =>
      signDeviceReset(accountId, input, options),
    signHistoryBackup: (
      gesture: { readonly createdAt: number },
      text: string,
      options?: WalletSignOptions,
    ) => signHistoryBackupMessage(accountId, gesture, text, options),
    signAppAdmin: (text: string, options: AppWalletSignOptions) => signAppAdmin(accountId, text, options),
    signAppRegistration: (text: string, options: AppWalletSignOptions) => signAppRegistration(accountId, text, options),
    signAppManage: (text: string, options: AppManageSignOptions) => signAppManage(accountId, text, options),
    signAppKeysRevokeAll: (text: string, options: AppWalletSignOptions) => signAppKeysRevokeAll(accountId, text, options),
    signBusinessDeviceRegistration: (text: string, options: AppWalletSignOptions) =>
      signBusinessDeviceRegistration(accountId, text, options),
    signBusinessDevicesRevokeAll: (text: string, options: AppWalletSignOptions) =>
      signBusinessDevicesRevokeAll(accountId, text, options),
    async executeTransaction(transactionBytes: Uint8Array, options?: { beforeRequest?: () => void }) {
      const stopWatching = watchRelayResumeWhileSigning(connector);
      try {
        await nudgeRelayTransport(connector);
        await pruneDeadSessions(connector, accountId);
        await waitForSigner(connector, accountId);
        if (!findMatchingSigner(connector, accountId)) {
          throw new WalletNotRespondingError();
        }
        // Do not ping before send. HashPack often ignores wc_sessionPing, and a
        // 4s wait here blocked payments even after the user could approve. The
        // frozen tx id, send lock, and mirror confirmation still prevent double pay.
        // Recheck synchronously after the awaits above and before the WC request.
        options?.beforeRequest?.();
        let binary = "";
        for (const byte of transactionBytes) binary += String.fromCharCode(byte);
        const request = Promise.resolve().then(() =>
          connector.signAndExecuteTransaction({
            signerAccountId,
            transactionList: btoa(binary),
          }),
        );
        request.catch(() => undefined);
        let result: { transactionId?: string };
        try {
          // The request is already on the wire. A later ping failure is a timeout,
          // not proof the wallet rejected or never received the transfer.
          await awaitApproval(connector, request, WALLET_TX_TIMEOUT_MS, WALLET_CONNECT_RETURN_GRACE_MS);
          result = await request;
        } catch (cause) {
          throw describeSignFailure(cause);
        }
        if (result.transactionId) return { transactionId: result.transactionId };
        try {
          const { Transaction } = await import("@hiero-ledger/sdk");
          const parsed = Transaction.fromBytes(transactionBytes);
          const frozenId = parsed.transactionId?.toString();
          if (frozenId) return { transactionId: frozenId };
        } catch {
          // Fall through: the caller still has the client-frozen id.
        }
        throw new Error("Wallet did not return a transaction ID");
      } finally {
        stopWatching();
      }
    },
    async disconnect() {
      await disconnectWalletConnect(connector);
    },
  };
}

/**
 * Log out of WalletConnect cleanly. Never throws and never blocks longer than
 * DISCONNECT_BUDGET_MS + STALE_CLEANUP_BUDGET_MS: a relay/network error must not
 * leave the app half logged out. Clears the cached in-flight connect, closes the
 * modal, drops the active session, and removes leftover pairings so the next
 * connect() opens a fresh `wc:` pairing.
 */
async function disconnectWalletConnect(connector: ConnectorHandle): Promise<void> {
  connectGeneration += 1;
  const logoutGeneration = connectGeneration;
  inFlightConnect = null;
  forceFreshPairing = true;
  // Persist the logout synchronously so a reload during a slow logout cannot restore it.
  markLoggedOut();
  // Snapshot exactly what belonged to the logged-out session, then start deleting only
  // those topics right away (before disconnectAll, which waits on the relay). The store's
  // delete removes the record from memory synchronously and persists in the background.
  const oldSessionTopics = snapshotSessionTopics(connector);
  const oldPairingTopics = snapshotPairingTopics(connector);
  const earlyCleanup = Promise.all([
    deleteStoredSessions(connector, oldSessionTopics),
    deleteStoredPairings(connector, oldPairingTopics),
  ]).catch(() => undefined);
  // Retire this connector instance: a disconnectAll() that outlives its timeout keeps
  // running and ends with `this.signers = []` on *its own* instance. Dropping the cached
  // reference makes the next connect()/restore() build a fresh DAppConnector, so that
  // late completion can never wipe the next login's signers.
  connectorPromise = null;
  closeModalQuietly(connector);
  try {
    if ((connector.signers?.length ?? 0) > 0) connector.signers = [];
  } catch {
    // ignore
  }
  try {
    await withTimeout(
      Promise.resolve().then(() => connector.disconnectAll()),
      DISCONNECT_BUDGET_MS,
    );
  } catch {
    // ignore: local cleanup below still runs
  }
  await earlyCleanup;
  if (logoutGeneration !== connectGeneration) {
    // A newer connect()/disconnect() happened while this logout was waiting on the relay.
    // Never touch storage again: it may now hold the next login's session.
    return;
  }
  try {
    if ((connector.signers?.length ?? 0) > 0) connector.signers = [];
  } catch {
    // ignore
  }
  // Re-apply only for the snapshotted old topics (e.g. if the library rewrote them).
  await deleteStoredSessions(connector, oldSessionTopics);
  if (logoutGeneration !== connectGeneration) return;
  await dropPairingsByTopic(connector, oldPairingTopics);
}

function snapshotSessionTopics(connector: ConnectorHandle): string[] {
  try {
    return (connector.walletConnectClient?.session?.getAll?.() ?? [])
      .map((item) => item?.topic)
      .filter((topic): topic is string => Boolean(topic));
  } catch {
    return [];
  }
}

function snapshotPairingTopics(connector: ConnectorHandle): string[] {
  try {
    return (connector.walletConnectClient?.core?.pairing?.getPairings?.() ?? [])
      .map((item) => item?.topic)
      .filter((topic): topic is string => Boolean(topic));
  } catch {
    return [];
  }
}

/** Delete only the given session topics from local storage (no relay round trip). */
async function deleteStoredSessions(connector: ConnectorHandle, topics: string[]): Promise<void> {
  try {
    const store = connector.walletConnectClient?.session;
    if (!store?.delete || topics.length === 0) return;
    const remove = store.delete.bind(store);
    // Start every delete synchronously (the in-memory removal happens before the first await).
    const pending = topics.map((topic) => {
      try {
        // Invoke immediately so the record leaves the in-memory store before we return.
        return withTimeout(
          Promise.resolve(remove(topic, { code: 6000, message: "User disconnected." })).catch(
            () => undefined,
          ),
          PER_PAIRING_CLEANUP_MS,
        );
      } catch {
        return Promise.resolve(undefined);
      }
    });
    await withTimeout(Promise.all(pending), STALE_CLEANUP_BUDGET_MS);
  } catch {
    // Never block logout on cleanup errors.
  }
}

/** Delete only the given pairing topics from local storage (no relay round trip). */
async function deleteStoredPairings(connector: ConnectorHandle, topics: string[]): Promise<void> {
  try {
    const store = connector.walletConnectClient?.core?.pairing?.pairings;
    if (!store?.delete || topics.length === 0) return;
    const remove = store.delete.bind(store);
    const pending = topics.map((topic) => {
      try {
        return withTimeout(
          Promise.resolve(remove(topic, { code: 6000, message: "User disconnected." })).catch(
            () => undefined,
          ),
          PER_PAIRING_CLEANUP_MS,
        );
      } catch {
        return Promise.resolve(undefined);
      }
    });
    await withTimeout(Promise.all(pending), STALE_CLEANUP_BUDGET_MS);
  } catch {
    // Never block logout on cleanup errors.
  }
}

/** Relay-disconnect (bounded) only the given pairing topics, falling back to local deletion. */
async function dropPairingsByTopic(connector: ConnectorHandle, topics: string[]): Promise<void> {
  try {
    const pairing = connector.walletConnectClient?.core?.pairing;
    if (!pairing?.getPairings || topics.length === 0) return;
    const wanted = new Set(topics);
    const targets = pairing.getPairings().filter((p) => Boolean(p?.topic) && wanted.has(p.topic));
    await withTimeout(
      Promise.all(
        targets.map(async (p) => {
          let disconnected = false;
          if (pairing.disconnect) {
            const result = await withTimeout(
              Promise.resolve()
                .then(() => pairing.disconnect?.({ topic: p.topic }))
                .then(() => "ok" as const),
              PER_PAIRING_CLEANUP_MS,
            );
            disconnected = result === "ok";
          }
          if (!disconnected && pairing.pairings?.delete) {
            await withTimeout(
              Promise.resolve().then(() =>
                pairing.pairings?.delete?.(p.topic, { code: 6000, message: "User disconnected." }),
              ),
              PER_PAIRING_CLEANUP_MS,
            );
          }
        }),
      ),
      STALE_CLEANUP_BUDGET_MS,
    );
  } catch {
    // Never block logout on cleanup errors.
  }
}

/** Remove every pairing, including ones that still back a session (used on logout). */
async function dropAllPairings(connector: ConnectorHandle): Promise<void> {
  try {
    const pairing = connector.walletConnectClient?.core?.pairing;
    if (!pairing?.getPairings) return;
    const all = pairing.getPairings().filter((p) => Boolean(p?.topic));
    await withTimeout(
      Promise.all(
        all.map(async (p) => {
          let disconnected = false;
          if (pairing.disconnect) {
            const result = await withTimeout(
              Promise.resolve()
                .then(() => pairing.disconnect?.({ topic: p.topic }))
                .then(() => "ok" as const),
              PER_PAIRING_CLEANUP_MS,
            );
            disconnected = result === "ok";
          }
          if (!disconnected && pairing.pairings?.delete) {
            await withTimeout(
              Promise.resolve().then(() =>
                pairing.pairings?.delete?.(p.topic, { code: 6000, message: "User disconnected." }),
              ),
              PER_PAIRING_CLEANUP_MS,
            );
          }
        }),
      ),
      STALE_CLEANUP_BUDGET_MS,
    );
  } catch {
    // Never block logout on cleanup errors.
  }
}

/**
 * Remove WalletConnect sessions left in local storage without a relay round trip, so a
 * fresh connector does not restore a logged-out account. Best-effort and bounded.
 */
async function dropStoredSessions(connector: ConnectorHandle): Promise<void> {
  try {
    const store = connector.walletConnectClient?.session as
      | { getAll?: () => SessionRecord[]; delete?: (topic: string, reason: { code: number; message: string }) => Promise<void> }
      | undefined;
    if (!store?.getAll || !store.delete) return;
    const sessions = store.getAll().filter((item) => Boolean(item?.topic));
    await withTimeout(
      Promise.all(
        sessions.map((item) =>
          withTimeout(
            Promise.resolve()
              .then(() => store.delete?.(item.topic, { code: 6000, message: "User disconnected." }))
              .catch(() => undefined),
            PER_PAIRING_CLEANUP_MS,
          ),
        ),
      ),
      STALE_CLEANUP_BUDGET_MS,
    );
  } catch {
    // Never block pairing on cleanup errors.
  }
}

function existingSession(connector: ConnectorHandle): HederaWalletSession | null {
  const signers = connector.signers ?? [];
  if (signers.length === 0) return null;
  // Multi-account: "Add another wallet" keeps several WalletConnect signers. After a
  // relaunch, restore the account Gram last had active, not whichever signer is first.
  let active: string | null = null;
  try {
    const raw = localStorage.getItem("gram-active-account-v1");
    const parsedActive = raw ? parseAccountId(raw) : null;
    active = parsedActive?.ok ? parsedActive.accountId : null;
  } catch {
    active = null;
  }
  const liveTopics = new Set(peerSessions(connector).map((s) => s.topic));
  const liveSigners = liveTopics.size > 0
    ? signers.filter((item) => !item.topic || liveTopics.has(item.topic))
    : signers;
  if (liveSigners.length === 0) return null;
  const preferred = active
    ? liveSigners.find((item) => {
        const parsed = parseSignerAccountId(item.getAccountId().toString());
        return parsed.ok && parsed.accountId === active && signerMatchesAccount(connector, item, parsed.accountId);
      })
    : undefined;
  const signer =
    preferred ??
    liveSigners.find((item) => {
      const parsed = parseSignerAccountId(item.getAccountId().toString());
      return parsed.ok && signerMatchesAccount(connector, item, parsed.accountId);
    });
  if (!signer) return null;
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok) return null;
  return sessionFromConnector(connector, parsed.accountId);
}


async function connectFresh(
  projectId: string,
  timeoutMs: number,
  graceMs: number,
  options: { requiredAccount?: string; forcePair?: boolean } = {},
): Promise<HederaWalletSession> {
  const connector = await loadConnector(projectId);
  const generation = connectGeneration;

  if (forceFreshPairing) {
    // Logged out since the last session: never reuse a leftover session/signer.
    forceFreshPairing = false;
    // Never call disconnectAll() here: it cannot be cancelled, and if it settles late it
    // clears `signers` on this very instance, which is about to hold the new session.
    // Clear leftover local state directly instead (sessions restored from storage by a
    // fresh instance, plus every pairing).
    await dropStoredSessions(connector);
    try {
      if ((connector.signers?.length ?? 0) > 0) connector.signers = [];
    } catch {
      // ignore
    }
    await dropAllPairings(connector);
  } else {
    // A previous attempt may have been approved after we stopped waiting (e.g. the
    // user came back from HashPack late). Reuse that session instead of re-pairing.
    if (!options.forcePair) {
      const already = options.requiredAccount
        ? existingSessionForAccount(connector, options.requiredAccount)
        : existingSession(connector);
      if (already) return already;
    }

    await cleanupStalePairings(connector);
  }
  void nudgeRelayTransport(connector);

  // The signed-in app never pairs inside a frame. HashPack uses /embed instead.
  if (typeof window !== "undefined" && isFramedWindow(window)) {
    throw new Error("Gram cannot connect a wallet while framed. Open Gram in a new tab or use /embed.");
  }
  if (!preparedConnect) prepareConnectPairing();
  const approval = preparedConnect && isMobileBrowser()
    ? Promise.resolve().then(async () => {
        const pending = preparedConnect;
        preparedConnect = null;
        if (!pending) return connector.openModal(undefined, true);
        const session = await pending.approval();
        if (connector.onSessionConnected) await connector.onSessionConnected(session);
        return session;
      })
    : // throwErrorOnReject=true so closing the modal (cancel) rejects promptly.
      Promise.resolve().then(() => connector.openModal(undefined, true));
  // Keep a late settlement from surfacing as an unhandled rejection.
  approval.catch(() => undefined);

  try {
    await awaitApproval(connector, approval, timeoutMs, graceMs);
  } catch (cause) {
    closeModalQuietly(connector);
    // Drop abandoned pairings from this attempt in the background.
    void cleanupStalePairings(connector);
    throw cause;
  }

  if (generation !== connectGeneration) {
    // Logged out while this pairing was pending: discard the late approval and the
    // signer it installed so restore() cannot bring the logged-out account back.
    try {
      if ((connector.signers?.length ?? 0) > 0) connector.signers = [];
    } catch {
      // ignore
    }
    // Only wipe storage if no newer login started after that logout; otherwise the store
    // may already hold the next account's session.
    if (forceFreshPairing) {
      await dropStoredSessions(connector);
      await dropAllPairings(connector);
    }
    throw new Error("Wallet connection was cancelled by logging out. Tap Connect wallet to try again.");
  }
  keepMainnetSigners(connector);
  writePendingPairingTopic(null);
  const picked = options.requiredAccount
    ? existingSessionForAccount(connector, options.requiredAccount)
    : existingSession(connector);
  if (!picked) {
    for (const session of (connector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[]) {
      for (const raw of session.namespaces?.hedera?.accounts ?? []) {
        const parsed = parseSignerAccountId(raw);
        if (!parsed.ok) throw new Error(parsed.message);
      }
    }
    for (const signer of connector.signers ?? []) {
      const parsed = parseSignerAccountId(signer.getAccountId().toString());
      if (!parsed.ok) throw new Error(parsed.message);
    }
    if (options.requiredAccount) {
      throw new Error("You connected a different account. Reconnect with " + options.requiredAccount + ".");
    }
    throw new Error("WalletConnect did not return a Hedera account");
  }
  goneAccounts.delete(picked.accountId);
  // A fresh login succeeded: future reloads may restore this session again.
  clearLoggedOutMarker();
  return picked;
}


let preparedAdditional: PreparedPairing | null = null;
let preparingAdditional: Promise<void> | null = null;

/**
 * Pre-create a pairing URI so the Connect tap can open HashPack synchronously.
 * Does nothing when a usable session already exists.
 */
export function prepareConnectPairing(): void {
  const projectId = reownProjectId();
  if (!projectId || preparedConnect || preparingConnect) return;
  if (activeConnector && existingSession(activeConnector)) return;
  preparingConnect = (async () => {
    try {
      const connector = await loadConnector(projectId);
      if (existingSession(connector) || !connector.connectURI) return;
      const storedTopic = readPendingPairingTopic();
      const pendingPairing = storedTopic
        ? connector.walletConnectClient?.core?.pairing?.getPairings?.().find((item) => item.topic === storedTopic)
        : undefined;
      const pendingTopic =
        storedTopic && pendingPairing && !pairingIsExpired(pendingPairing) ? storedTopic : undefined;
      if (storedTopic && !pendingTopic) writePendingPairingTopic(null);
      const created = await connector.connectURI(pendingTopic);
      const { uri, approval } = created;
      if (!uri) return;
      Promise.resolve().then(approval).catch(() => undefined);
      preparedConnect = { uri, approval, topic: created.topic };
      if (created.topic) writePendingPairingTopic(created.topic);
      else {
        const topic = /(?:^|[?&]|wc:)([0-9a-f]{64})/i.exec(uri)?.[1];
        if (topic) writePendingPairingTopic(topic);
      }
    } catch {
      // Fall back to pairing on tap.
    } finally {
      preparingConnect = null;
    }
  })();
}

/**
 * Pre-create a WalletConnect pairing URI so "Add another wallet" can open HashPack
 * with that URI synchronously inside the tap (iOS drops deep links opened after an await).
 * Does not touch existing sessions.
 */
export function prepareAdditionalWalletPairing(): void {
  const projectId = reownProjectId();
  if (!projectId || preparedAdditional || preparingAdditional) return;
  preparingAdditional = (async () => {
    try {
      const connector = await loadConnector(projectId);
      if (!connector.connectURI) return;
      const { uri, approval } = await connector.connectURI();
      if (!uri) return;
      Promise.resolve().then(approval).catch(() => undefined);
      preparedAdditional = { uri, approval };
    } catch {
      // Fall back to pairing on tap.
    } finally {
      preparingAdditional = null;
    }
  })();
}

/**
 * Open HashPack for a new pairing synchronously inside the tap handler.
 * Returns true when a prepared pairing URI was included in the link.
 */
export function openHashPackForAdditionalPairing(currentAccountId?: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const mobile = isIOS() || /Android/i.test(navigator.userAgent || "");
    if (!mobile) return false;
    const prepared = preparedAdditional;
    window.location.href = prepared
      ? pairingDeepLink(prepared.uri, currentAccountId)
      : hashPackDeepLink(activeConnector, currentAccountId);
    return Boolean(prepared);
  } catch {
    return false;
  }
}

function accountFromSession(session: unknown): string | null {
  const accounts = (session as { namespaces?: { hedera?: { accounts?: string[] } } } | null)?.namespaces
    ?.hedera?.accounts;
  for (const raw of accounts ?? []) {
    const parts = raw.split(":");
    const parsed = parseAccountId(parts[parts.length - 1] ?? "");
    if (parsed.ok) return parsed.accountId;
  }
  return null;
}

/**
 * Pair an additional wallet without reusing or dropping the current WalletConnect
 * session. Resolves with the newly approved account's session.
 */
export async function connectAdditionalWallet(): Promise<HederaWalletSession> {
  const projectId = reownProjectId();
  if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
  const connector = await loadConnector(projectId);
  const before = new Set((connector.signers ?? []).map((s) => s.getAccountId().toString()));
  let approved: unknown = null;
  const prepared = preparedAdditional;
  preparedAdditional = null;
  if (prepared && connector.onSessionConnected) {
    approved = await prepared.approval();
  } else if (connector.connectURI && connector.onSessionConnected) {
    void nudgeRelayTransport(connector);
    const { uri, approval } = await connector.connectURI();
    if (!uri) throw new Error("WalletConnect did not return a pairing URI");
    // The tap already opened HashPack; show the modal too for QR / wallet choice.
    try {
      (
        connector.walletConnectModal as { openModal?: (o: { uri: string }) => void } | undefined
      )?.openModal?.({ uri });
    } catch {
      // Modal is optional.
    }
    approved = await approval();
  } else {
    approved = await connector.openModal(undefined, true);
    const id = accountFromSession(approved);
    if (!id) throw new Error("WalletConnect did not return a Hedera account");
    return sessionFromConnector(connector, id);
  }
  await connector.onSessionConnected!(approved);
  try {
    (connector.walletConnectModal as { closeModal?: () => void } | undefined)?.closeModal?.();
  } catch {
    // ignore
  }
  const fromSession = accountFromSession(approved);
  const fresh = (connector.signers ?? []).find((s) => !before.has(s.getAccountId().toString()));
  const freshParsed = fresh ? parseSignerAccountId(fresh.getAccountId().toString()) : null;
  const accountId = fromSession ?? (freshParsed?.ok ? freshParsed.accountId : null);
  if (!accountId) throw new Error("WalletConnect did not return a Hedera account");
  return sessionFromConnector(connector, accountId);
}

export function createWalletConnectConnector(
  projectId: string | null = reownProjectId(),
  options: { timeoutMs?: number; returnGraceMs?: number } = {},
): WalletConnector {
  const timeoutMs = options.timeoutMs ?? WALLET_CONNECT_TIMEOUT_MS;
  const graceMs = options.returnGraceMs ?? WALLET_CONNECT_RETURN_GRACE_MS;
  return {
    async connect() {
      if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
      openHashPackForConnect();
      if (inFlightConnect) return inFlightConnect;
      // Bump the generation so a previous logout's delayed cleanup can never touch this login.
      connectGeneration += 1;
      const attempt = connectFresh(projectId, timeoutMs, graceMs);
      inFlightConnect = attempt;
      try {
        return await attempt;
      } catch (cause) {
        // Reset cached state so the next tap on Connect wallet starts a fresh pairing.
        inFlightConnect = null;
        throw cause;
      } finally {
        if (inFlightConnect === attempt) inFlightConnect = null;
      }
    },
    async reconnect(accountId?: string) {
      if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
      const target = accountId ?? readActiveAccountId() ?? existingSession(activeConnector ?? (await loadConnector(projectId)))?.accountId;
      if (target) openHashPackApp(target);
      if (inFlightConnect) return inFlightConnect;
      const attempt = (async () => {
        const connector = await loadConnector(projectId);
        const wanted = target ?? readActiveAccountId();
        if (wanted) {
          // Explicit reconnect always drops this account's local signer, including a
          // zombie session HashPack already killed, and pairs that account again.
          await dropAccountSession(connector, wanted);
          bumpSigningEpoch(wanted);
          return connectFresh(projectId, timeoutMs, graceMs, { requiredAccount: wanted, forcePair: true });
        }
        return connectFresh(projectId, timeoutMs, graceMs);
      })();
      inFlightConnect = attempt;
      try {
        const session = await attempt;
        if (target && session.accountId !== target) {
          throw new Error("You connected " + session.accountId + ". Reconnect with " + target + ".");
        }
        return session;
      } finally {
        if (inFlightConnect === attempt) inFlightConnect = null;
      }
    },
    async restore() {
      if (!projectId) return null;
      if (typeof window !== "undefined" && isFramedWindow(window)) return null;
      if (isMarkedLoggedOut()) return null;
      const connector = await loadConnector(projectId);
      if (isMarkedLoggedOut()) return null;
      keepMainnetSigners(connector);
      const restored = existingSession(connector);
      if (!restored) prepareConnectPairing();
      return restored;
    },
    sessionState,
    async disconnect(accountId: string) {
      const connector = activeConnector ?? (projectId ? await loadConnector(projectId) : null);
      if (!connector) return;
      bumpSigningEpoch(accountId);
      await dropAccountSession(connector, accountId);
    },
    signLoginMessage,
    signHistoryBackupMessage,
    signAppAdmin,
    signAppRegistration,
    signAppManage,
    signAppKeysRevokeAll,
    signBusinessDeviceRegistration,
    signBusinessDevicesRevokeAll,
  };
}

function existingSessionForAccount(connector: ConnectorHandle, accountId: string): HederaWalletSession | null {
  const signer = findMatchingSigner(connector, accountId);
  if (!signer) return null;
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok || parsed.accountId !== accountId) return null;
  return sessionFromConnector(connector, parsed.accountId);
}

async function dropAccountSession(connector: ConnectorHandle, accountId: string): Promise<void> {
  const sessions = ((connector.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[]).filter((session) =>
    sessionMatchesAccount(session, accountId),
  );
  const topics = sessions.map((session) => session.topic).filter(Boolean);
  await deleteStoredSessions(connector, topics);
  try {
    connector.signers = (connector.signers ?? []).filter((signer) => {
      const parsed = parseSignerAccountId(signer.getAccountId().toString());
      return !(parsed.ok && parsed.accountId === accountId);
    });
  } catch {
    // ignore
  }
  goneAccounts.add(accountId);
}

/** Promptless restore of a stored mainnet session. */
export async function restore(): Promise<HederaWalletSession | null> {
  const projectId = reownProjectId();
  if (!projectId) return null;
  if (isMarkedLoggedOut()) return null;
  const connector = await loadConnector(projectId);
  if (isMarkedLoggedOut()) return null;
  keepMainnetSigners(connector);
  const restored = existingSession(connector);
  if (!restored) prepareConnectPairing();
  return restored;
}

export async function connect(): Promise<HederaWalletSession> {
  const projectId = reownProjectId();
  if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
  return createWalletConnectConnector(projectId).connect() as Promise<HederaWalletSession>;
}

export async function reconnect(accountId: string): Promise<HederaWalletSession> {
  const projectId = reownProjectId();
  if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
  const connector = createWalletConnectConnector(projectId);
  if (!connector.reconnect) throw new Error("Reconnect is not available");
  return connector.reconnect(accountId) as Promise<HederaWalletSession>;
}

export async function disconnect(accountId: string): Promise<void> {
  const connector = createWalletConnectConnector();
  await connector.disconnect?.(accountId);
}
