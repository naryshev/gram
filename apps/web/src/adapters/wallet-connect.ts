import { parseAccountId } from "../lib/account.js";
import { MISSING_PROJECT_ID_NOTICE, reownProjectId } from "../lib/config.js";
import { normalizeWalletSignature } from "../lib/signature.js";
import type { WalletConnector } from "./interfaces.js";
import type { HederaWalletSession } from "./hedera-session.js";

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
  session?: {
    getAll?: () => SessionRecord[];
    delete?: (topic: string, reason: { code: number; message: string }) => Promise<void>;
  };
};

type ConnectorHandle = {
  openModal(pairingTopic?: string, throwErrorOnReject?: boolean): Promise<unknown>;
  disconnectAll(): Promise<void>;
  walletConnectClient?: SignClientLike;
  walletConnectModal?: { closeModal?: () => void };
  signers: Array<{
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
/** Upper bound on disconnectAll so a stuck relay can never block logout. */
const DISCONNECT_BUDGET_MS = 3_000;

async function loadConnector(projectId: string): Promise<ConnectorHandle> {
  if (!connectorPromise) {
    const pending = (async () => {
      await import("../polyfills.js");
      const [{ DAppConnector, HederaChainId, HederaJsonRpcMethod, HederaSessionEvent }, { LedgerId }] =
        await Promise.all([
          import("@hashgraph/hedera-wallet-connect"),
          import("@hiero-ledger/sdk"),
        ]);
      const metadata = {
        name: "Gram",
        description: "Wallet-to-wallet chat on Hedera mainnet",
        url: typeof window === "undefined" ? "https://app.usegram.app" : window.location.origin,
        icons: ["https://app.usegram.app/favicon.ico"],
      };
      const connector = new DAppConnector(
        metadata,
        LedgerId.MAINNET,
        projectId,
        Object.values(HederaJsonRpcMethod),
        [HederaSessionEvent.ChainChanged, HederaSessionEvent.AccountsChanged],
        [HederaChainId.Mainnet],
      );
      await connector.init({ logger: "error" });
      // DAppConnector.init swallows its own errors; a missing client means init failed.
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
      if (typeof window !== "undefined") window.removeEventListener("pageshow", onPageShow);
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
    if (typeof window !== "undefined") window.addEventListener("pageshow", onPageShow);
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

function sessionFromConnector(connector: ConnectorHandle, accountId: string): HederaWalletSession {
  const signerAccountId = hip30SignerAccountId(accountId);
  return {
    accountId,
    network: "mainnet",
    walletName: "Hedera wallet",
    async signMessage(ascii: string) {
      const result = await connector.signMessage({
        signerAccountId,
        message: ascii,
      });
      const native = typeof result === "string" ? result : (result.signatureMap ?? "");
      const signatureMapB64url = normalizeWalletSignature(native);
      if (!signatureMapB64url) throw new Error("Wallet returned a signature Gram could not normalize");
      return { signatureMapB64url };
    },
    async executeTransaction(transactionBytes: Uint8Array) {
      let binary = "";
      for (const byte of transactionBytes) binary += String.fromCharCode(byte);
      const result = await connector.signAndExecuteTransaction({
        signerAccountId,
        transactionList: btoa(binary),
      });
      if (!result.transactionId) throw new Error("Wallet did not return a transaction ID");
      return { transactionId: result.transactionId };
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
  inFlightConnect = null;
  forceFreshPairing = true;
  // Retire this connector instance: a disconnectAll() that outlives its timeout keeps
  // running and ends with `this.signers = []` on *its own* instance. Dropping the cached
  // reference makes the next connect()/restore() build a fresh DAppConnector, so that
  // late completion can never wipe the next login's signers.
  connectorPromise = null;
  closeModalQuietly(connector);
  try {
    await withTimeout(
      Promise.resolve().then(() => connector.disconnectAll()),
      DISCONNECT_BUDGET_MS,
    );
  } catch {
    // ignore: local cleanup below still runs
  }
  try {
    if ((connector.signers?.length ?? 0) > 0) connector.signers = [];
  } catch {
    // ignore
  }
  await dropStoredSessions(connector);
  await dropAllPairings(connector);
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
  const signer = connector.signers?.[0];
  if (!signer) return null;
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok) return null;
  return sessionFromConnector(connector, parsed.accountId);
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

  // throwErrorOnReject=true so closing the modal (cancel) rejects promptly.
  const approval = Promise.resolve().then(() => connector.openModal(undefined, true));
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
    await dropStoredSessions(connector);
    await dropAllPairings(connector);
    throw new Error("Wallet connection was cancelled by logging out. Tap Connect wallet to try again.");
  }
  const signer = connector.signers?.[0];
  if (!signer) throw new Error("WalletConnect did not return a Hedera account");
  const parsed = parseSignerAccountId(signer.getAccountId().toString());
  if (!parsed.ok) throw new Error(parsed.message);
  return sessionFromConnector(connector, parsed.accountId);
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
    async restore() {
      if (!projectId) return null;
      const connector = await loadConnector(projectId);
      return existingSession(connector);
    },
  };
}
