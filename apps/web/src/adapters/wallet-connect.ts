import { parseAccountId } from "../lib/account.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import { normalizeWalletSignature } from "../lib/signature.js";
import type { WalletConnector } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";
import { isFramedWindow, waitForIframeParentAnswer } from "../lib/hashpack-library-guard.js";
import { guardConnectorIframeAutoConnect, installHashPackLibraryGuard } from "../lib/hashpack-library-guard.js";

type PairingRecord = {
  topic: string;
  expiry?: number;
  active?: boolean;
};

type SessionRecord = {
  topic: string;
  pairingTopic?: string;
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
  session?: {
    getAll?: () => SessionRecord[];
    delete?: (topic: string, reason: { code: number; message: string }) => Promise<void>;
  };
};

type ConnectorHandle = {
  openModal(pairingTopic?: string, throwErrorOnReject?: boolean): Promise<unknown>;
  connectExtension?(extensionId: string, pairingTopic?: string): Promise<unknown>;
  extensions?: Array<{ id: string; available?: boolean; availableInIframe?: boolean }>;
  connectURI?(pairingTopic?: string): Promise<{ uri?: string; approval: () => Promise<unknown> }>;
  onSessionConnected?(session: unknown): Promise<void>;
  disconnectAll(): Promise<void>;
  walletConnectClient?: SignClientLike;
  walletConnectModal?: { closeModal?: () => void };
  signers: Array<{
    topic?: string;
    getAccountId(): { toString(): string };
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
        throw new Error("WalletConnect failed to initialize. Check your connection and tap Connect wallet to try again.");
      }
      return connector as unknown as ConnectorHandle;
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

/**
 * Remove pairings left over from abandoned/expired connection attempts so old
 * `wc:` topics don't pile up on the relay. Pairings that back a live session are kept.
 * Every step is best-effort: cleanup failures never block a new pairing.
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
      livePairingTopics = new Set(sessions.map((s) => s.pairingTopic).filter((t): t is string => Boolean(t)));
    } catch {
      // Treat as no live sessions.
    }
    // If a signer exists but sessions could not be read, keep active pairings to avoid breaking it.
    const hasSigners = (connector.signers?.length ?? 0) > 0;
    const stale = pairing.getPairings().filter((p) => {
      if (!p?.topic) return false;
      if (livePairingTopics.has(p.topic)) return false;
      if (hasSigners && livePairingTopics.size === 0 && p.active) return false;
      return true;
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

function findMatchingSigner(connector: ConnectorHandle, accountId?: string) {
  const signers = connector.signers ?? [];
  if (!accountId) return signers[0];
  return signers.find((s) => matchesAccount(s.getAccountId().toString(), accountId));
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
  const parsed = parseSignerAccountId(raw);
  return parsed.ok && parsed.accountId === accountId;
}

function peerSessions(connector: ConnectorHandle | null | undefined, accountId?: string): PeerSession[] {
  try {
    return ((connector?.walletConnectClient?.session?.getAll?.() ?? []) as PeerSession[]).filter((item) => {
      if (!item?.topic) return false;
      if (item.expiry && item.expiry * 1000 <= Date.now()) return false;
      const accounts = item.namespaces?.hedera?.accounts;
      if (accountId && accounts && !accounts.some((a) => matchesAccount(a, accountId))) return false;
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
    // HashPack's current session metadata has no redirect. Its native scheme opens
    // the app directly from an iOS home-screen PWA.
    base = isIOS() ? HASHPACK_NATIVE_LINK : HASHPACK_APP_LINK;
  }
  return base;
}

let activeConnector: ConnectorHandle | null = null;

/**
 * Open HashPack synchronously inside a user gesture. window.location.href hands the
 * custom scheme to the installed app without replacing the PWA page.
 */
export function openHashPackApp(accountId?: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const mobile = isIOS() || /Android/i.test(navigator.userAgent || "");
    if (!mobile) return false;
    window.location.href = hashPackDeepLink(activeConnector, accountId);
    return true;
  } catch {
    return false;
  }
}

export function walletSessionIsLive(accountId?: string): boolean {
  // Unknown connector (or a failed restore): offer Reconnect wallet.
  if (!activeConnector) return false;
  return hasLiveWalletSession(activeConnector, accountId);
}

const pendingSignatureCancels = new Set<() => void>();
export const WALLET_RECONNECT_MESSAGE =
  "The previous signing request was cancelled to reconnect your wallet.";

function cancelPendingSignatures(): void {
  for (const cancel of [...pendingSignatureCancels]) cancel();
  pendingSignatureCancels.clear();
}

function sessionFromConnector(connector: ConnectorHandle, accountId: string): HederaWalletSession {
  const signerAccountId = hip30SignerAccountId(accountId);
  return {
    accountId,
    network: "mainnet",
    walletName: "Hedera wallet",
    async signMessage(ascii: string) {
      // While the user is in HashPack on iOS, the relay socket can be suspended; if the
      // approval response is not delivered the signature promise never settles and the
      // approved device link is lost. Nudge the relay when the page becomes visible again.
      const stopWatching = watchRelayResumeWhileSigning(connector);
      let result: unknown;
      try {
        // A restored session can be asked to sign before its relay socket is back up
        // (iOS suspends it in the background). Reopen it first so the request is
        // delivered to the live session instead of sitting in the relay queue.
        await nudgeRelayTransport(connector);
        // A restored connector can briefly report no signers while WalletConnect finishes
        // loading sessions from IndexedDB (slow on iOS after returning from HashPack).
        // Wait a little before declaring the session unusable.
        await pruneDeadSessions(connector, accountId);
        await waitForSigner(connector, accountId);
        if (!findMatchingSigner(connector, accountId)) {
          throw new Error(WALLET_SESSION_NOT_READY_MESSAGE);
        }
        // hedera_signMessage takes the plain UTF-8 text (HIP JSON-RPC / DAppConnector docs).
        const request = Promise.resolve().then(() =>
          connector.signMessage({
            signerAccountId,
            message: ascii,
          }),
        );
        // If the timeout wins, a later rejection must not surface as unhandled.
        request.catch(() => undefined);
        let cancel: (() => void) | undefined;
        try {
          const cancelled = new Promise<never>((_, reject) => {
            cancel = () => reject(new Error(WALLET_RECONNECT_MESSAGE));
          });
          pendingSignatureCancels.add(cancel!);
          try {
            await Promise.race([
              awaitApproval(connector, request, WALLET_SIGN_TIMEOUT_MS, WALLET_CONNECT_RETURN_GRACE_MS),
              cancelled,
            ]);
          } catch (cause) {
            // iOS can deliver the approved signature just after the page regains
            // focus, or after the local timeout. Keep the in-flight response.
            const recovered = await recoverLateWalletResult(connector, request, WALLET_CONNECT_RETURN_GRACE_MS);
            if (recovered.ok) {
              result = recovered.value;
            } else {
              throw cause;
            }
          }
          if (result === undefined) result = await Promise.race([request, cancelled]);
        } finally {
          if (cancel) pendingSignatureCancels.delete(cancel);
        }
      } catch (cause) {
        throw describeSignFailure(cause);
      } finally {
        stopWatching();
      }
      const native = extractWalletSignature(result);
      const signatureMapB64url = native ? normalizeWalletSignature(native) : null;
      if (!signatureMapB64url) throw new Error("Wallet returned a signature Gram could not normalize");
      return { signatureMapB64url };
    },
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
    ? liveSigners.find((item) => matchesAccount(item.getAccountId().toString(), active))
    : undefined;
  const signer = preferred ?? liveSigners[0];
  if (!signer) return null;
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok) return null;
  return sessionFromConnector(connector, parsed.accountId);
}


async function connectViaHashPackIframe(connector: ConnectorHandle): Promise<unknown> {
  if (!connector.connectExtension) {
    throw new Error("This wallet library cannot connect inside the HashPack browser.");
  }
  const deadline = Date.now() + 4000;
  let extension = connector.extensions?.find((item) => item.availableInIframe && item.available !== false);
  while (!extension && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    extension = connector.extensions?.find((item) => item.availableInIframe && item.available !== false);
  }
  if (!extension) {
    throw new Error("HashPack did not respond inside its dApp browser. Close and reopen Gram from HashPack.");
  }
  return connector.connectExtension(extension.id);
}

async function connectFresh(
  projectId: string,
  timeoutMs: number,
  graceMs: number,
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
    const already = existingSession(connector);
    if (already) return already;

    await cleanupStalePairings(connector);
  }
  void nudgeRelayTransport(connector);

  // Inside HashPack's dApp browser the parent speaks the iframe transport.
  // DAppConnector.connectExtension posts hedera-iframe-connect to window.parent.
  // Use the same timeout, rejection handling, and post-logout cleanup as the modal path.
  // Use the in-frame path only when this window is framed and window.parent
  // answers hedera-iframe-query. The parent origin is not part of this check.
  const inHashPackFrame =
    typeof window !== "undefined" &&
    isFramedWindow(window) &&
    (await waitForIframeParentAnswer(1500, window));
  const approval = inHashPackFrame
    ? Promise.resolve().then(() => connectViaHashPackIframe(connector))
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
  const signer = connector.signers?.[0];
  if (!signer) throw new Error("WalletConnect did not return a Hedera account");
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok) throw new Error(parsed.message);
  // A fresh login succeeded: future reloads may restore this session again.
  clearLoggedOutMarker();
  return sessionFromConnector(connector, parsed.accountId);
}


type PreparedPairing = { uri: string; approval: () => Promise<unknown> };
let preparedAdditional: PreparedPairing | null = null;
let preparingAdditional: Promise<void> | null = null;

function pairingDeepLink(uri: string, accountId?: string): string {
  const base = hashPackDeepLink(activeConnector, accountId);
  const prefix = base.endsWith("/") || base.endsWith(":") ? base : base + "/";
  return `${prefix}wc?uri=${encodeURIComponent(uri)}`;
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
    async reconnect() {
      if (!projectId) throw new Error(MISSING_PROJECT_ID_NOTICE);
      if (inFlightConnect) return inFlightConnect;
      connectGeneration += 1;
      const attempt = (async () => {
        await loadConnector(projectId);
        forceFreshPairing = true;
        cancelPendingSignatures();
        return connectFresh(projectId, timeoutMs, graceMs);
      })();
      inFlightConnect = attempt;
      try {
        return await attempt;
      } finally {
        if (inFlightConnect === attempt) inFlightConnect = null;
      }
    },
    async restore() {
      if (!projectId) return null;
      if (isMarkedLoggedOut()) return null;
      const connector = await loadConnector(projectId);
      if (isMarkedLoggedOut()) return null;
      return existingSession(connector);
    },
  };
}
