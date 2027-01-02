import {
  ApiError,
  createApiClient,
  type ApiClient,
  type ApiClientOptions,
} from "@gram/api-client";
import type { StoredDevice } from "./device-keys.js";
import { devicePkB64, signDeviceAuth } from "./device-keys.js";

export interface TokenPair {
  access: string;
  refresh: string;
}

export interface GramApiSession {
  client: ApiClient;
  tokens: TokenPair | null;
  authenticate(account: string, device: StoredDevice): Promise<TokenPair>;
  setTokens(account: string, nextTokens: TokenPair): void;
  refresh(): Promise<string>;
  /**
   * Detach the active account from memory without deleting or revoking its
   * persisted tokens (used when switching between signed-in accounts).
   */
  detach(): void;
  /**
   * Revoke and delete persisted tokens for one specific account without
   * disturbing other accounts' stored tokens.
   */
  clearAccount(targetAccount: string): void;
  clear(): void;
}

/** Thrown when an auth response arrives after logout or an account switch. */
export class StaleAuthError extends Error {
  constructor() {
    super("Gram session changed while authenticating.");
    this.name = "StaleAuthError";
  }
}

export function tokenKey(account: string): string {
  return `gram-api-tokens:${account}`;
}

export function readStoredTokens(account: string): TokenPair | null {
  try {
    const raw = sessionStorage.getItem(tokenKey(account));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TokenPair>;
    if (typeof parsed.access === "string" && typeof parsed.refresh === "string") {
      return { access: parsed.access, refresh: parsed.refresh };
    }
  } catch {
    return null;
  }
  return null;
}

export function writeStoredTokens(account: string, tokens: TokenPair | null): void {
  if (!tokens) {
    sessionStorage.removeItem(tokenKey(account));
    return;
  }
  sessionStorage.setItem(tokenKey(account), JSON.stringify(tokens));
}

/**
 * Inspect a JWT's `exp` claim (without verifying its signature) to detect
 * locally expired tokens for account-switcher status display. Non-JWT opaque
 * tokens return `false` (not expired locally).
 */
/** True when token is a 3-part JWT with a numeric exp still valid past bufferMs. */
export function isFreshJwt(token: string, bufferMs = 30_000, nowMs = Date.now()): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp)) return false;
    return decoded.exp * 1000 > nowMs + bufferMs;
  } catch {
    return false;
  }
}

export function isJwtExpired(token: string, nowMs = Date.now()): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const b64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as { exp?: unknown };
    if (typeof decoded.exp !== "number" || !Number.isFinite(decoded.exp)) return false;
    return decoded.exp * 1000 <= nowMs;
  } catch {
    return false;
  }
}

export function createGramApiSession(options: {
  baseUrl: string;
  fetch?: typeof fetch;
}): GramApiSession {
  let account: string | null = null;
  let tokens: TokenPair | null = null;
  let refreshInFlight: Promise<string> | null = null;
  // Bumped by clear(), detach(), and whenever authenticate() targets a different account, so
  // an authenticate()/refresh() that was in flight for a previous account or a
  // logged-out session can never write its tokens back afterwards.
  let epoch = 0;

  const clientOptions: ApiClientOptions = {
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    timeoutMs: 15_000,
    getAccessToken: () => tokens?.access,
    getRefreshToken: () => tokens?.refresh,
  };
  const raw = createApiClient(clientOptions);

  async function withRefresh<T>(run: () => Promise<T>): Promise<T> {
    const sent = tokens?.access;
    const started = epoch;
    try {
      return await run();
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 401 || !tokens?.refresh) throw cause;
      if (started !== epoch) throw new StaleAuthError();
      // A late 401 for an older token can use the token another request already obtained.
      if (tokens.access === sent) await session.refresh();
      if (started !== epoch) throw new StaleAuthError();
      if (!tokens?.access || tokens.access === sent) throw cause;
      return run();
    }
  }

  function revokeRefreshToken(refreshToken: string | undefined): void {
    if (!refreshToken) return;
    const fetchImpl = options.fetch ?? fetch;
    const base = options.baseUrl.replace(/\/$/, "");
    void fetchImpl(`${base}/v1/auth/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${refreshToken}`, accept: "application/json" },
    }).catch(() => undefined);
  }

  const client: ApiClient = {
    ...raw,
    devicesRevoke: (body) => withRefresh(() => raw.devicesRevoke(body)),
    devicesList: () => withRefresh(() => raw.devicesList()),
    devicesLabel: (deviceId, body) => withRefresh(() => raw.devicesLabel(deviceId, body)),
    directorySubmit: (body) => withRefresh(() => raw.directorySubmit(body)),
    keypackagesPut: (body) => withRefresh(() => raw.keypackagesPut(body)),
    keypackagesClaim: (body) => withRefresh(() => raw.keypackagesClaim(body)),
    keypackagesClaimBatch: (body) => withRefresh(() => raw.keypackagesClaimBatch(body)),
    keypackagesCount: () => withRefresh(() => raw.keypackagesCount()),
    topicsCreate: (body) => withRefresh(() => raw.topicsCreate(body)),
    dmsCreate: (body) => withRefresh(() => raw.dmsCreate(body)),
    groupsCreate: (body) => withRefresh(() => raw.groupsCreate(body)),
    conversationsList: () => withRefresh(() => raw.conversationsList()),
    conversationsAvatar: ((id: string, options?: { ifNoneMatch?: string }) =>
      withRefresh(() =>
        options ? raw.conversationsAvatar(id, options) : raw.conversationsAvatar(id),
      )) as ApiClient["conversationsAvatar"],
    conversationsUpdate: (id, body) => withRefresh(() => raw.conversationsUpdate(id, body)),
    conversationsPendingAdd: (id, body) =>
      withRefresh(() => raw.conversationsPendingAdd(id, body)),
    conversationsPendingRemove: (id, account) =>
      withRefresh(() => raw.conversationsPendingRemove(id, account)),
    conversationsPendingComplete: (id, body) =>
      withRefresh(() => raw.conversationsPendingComplete(id, body)),
    conversationsAcl: (id, body) => withRefresh(() => raw.conversationsAcl(id, body)),
    topicsMessagesPost: (topicId, body, idempotencyKey) =>
      withRefresh(() => raw.topicsMessagesPost(topicId, body, idempotencyKey)),
    topicsMessagesGet: (topicId, query) => withRefresh(() => raw.topicsMessagesGet(topicId, query)),
    blobsCreate: (body) => withRefresh(() => raw.blobsCreate(body)),
    blobsPresignUpload: (body) => withRefresh(() => raw.blobsPresignUpload(body)),
    blobsPresignDownload: (blobId) => withRefresh(() => raw.blobsPresignDownload(blobId)),
    pushSubscribe: (body) => withRefresh(() => raw.pushSubscribe(body)),
    pushUnsubscribe: (id) => withRefresh(() => raw.pushUnsubscribe(id)),
    serversCreate: (body) => withRefresh(() => raw.serversCreate(body)),
    serversGet: (id) => withRefresh(() => raw.serversGet(id)),
    serversChannelCreate: (id, body) => withRefresh(() => raw.serversChannelCreate(id, body)),
    serversInvite: (id, body) => withRefresh(() => raw.serversInvite(id, body)),
    serversInviteRevoke: (id, code) => withRefresh(() => raw.serversInviteRevoke(id, code)),
    invitesCreate: (body) => withRefresh(() => raw.invitesCreate(body)),
    invitesJoin: (code) => withRefresh(() => raw.invitesJoin(code)),
    invitesRedeem: (code) => withRefresh(() => raw.invitesRedeem(code)),
    serversSetRole: (id, acct, body) => withRefresh(() => raw.serversSetRole(id, acct, body)),
    serversPending: (id) => withRefresh(() => raw.serversPending(id)),
    wsTicket: () => withRefresh(() => raw.wsTicket()),
  };

  const session: GramApiSession = {
    client,
    get tokens() {
      return tokens;
    },
    async authenticate(nextAccount, device) {
      if (account !== null && account !== nextAccount) {
        // Switching accounts: drop the previous account's in-memory tokens first.
        epoch += 1;
        tokens = null;
        refreshInFlight = null;
      }
      const started = epoch;
      const stale = () => started !== epoch;
      account = nextAccount;
      const stored = readStoredTokens(nextAccount);
      if (stored) {
        if (isFreshJwt(stored.access) && !isJwtExpired(stored.refresh)) {
          tokens = stored;
          return stored;
        }
        try {
          // Share one rotating-refresh request with messages, WebSocket tickets and other calls.
          if (!refreshInFlight) tokens = stored;
          await session.refresh();
          if (stale()) throw new StaleAuthError();
          if (!tokens) throw new StaleAuthError();
          return tokens;
        } catch (cause) {
          if (cause instanceof StaleAuthError || stale()) throw new StaleAuthError();
          // Rate limiting does not invalidate the session; keep the refresh token.
          if (cause instanceof ApiError && cause.status === 429) throw cause;
          tokens = null;
          writeStoredTokens(nextAccount, null);
        }
      }
      const devicePk = devicePkB64(device);
      const challenge = await raw.authChallenge({ account: nextAccount, devicePk });
      const sig = await signDeviceAuth(device, challenge.text);
      const issued = await raw.authToken({
        account: nextAccount,
        devicePk,
        nonce: challenge.nonce,
        sig,
      });
      if (stale()) throw new StaleAuthError();
      tokens = { access: issued.access, refresh: issued.refresh };
      writeStoredTokens(nextAccount, tokens);
      return tokens;
    },
    setTokens(nextAccount, nextTokens) {
      if (account !== null && account !== nextAccount) {
        epoch += 1;
        refreshInFlight = null;
      }
      account = nextAccount;
      tokens = { access: nextTokens.access, refresh: nextTokens.refresh };
      writeStoredTokens(nextAccount, tokens);
    },
    async refresh() {
      if (refreshInFlight) return refreshInFlight;
      const started = epoch;
      const pending: Promise<string> = (async () => {
        if (!tokens?.refresh) throw new Error("No refresh token is available.");
        const refreshed = await raw.authRefresh();
        if (started !== epoch || !tokens) throw new StaleAuthError();
        tokens = { access: refreshed.access, refresh: refreshed.refresh ?? tokens.refresh };
        if (account) writeStoredTokens(account, tokens);
        return tokens.access;
      })().finally(() => {
        if (refreshInFlight === pending) refreshInFlight = null;
      });
      refreshInFlight = pending;
      return refreshInFlight;
    },
    detach() {
      epoch += 1;
      tokens = null;
      account = null;
      refreshInFlight = null;
    },
    clearAccount(targetAccount) {
      const stored = readStoredTokens(targetAccount);
      const isCurrent = account === targetAccount;
      const refreshToken = (isCurrent ? tokens?.refresh : undefined) ?? stored?.refresh;
      writeStoredTokens(targetAccount, null);
      if (isCurrent) {
        epoch += 1;
        tokens = null;
        account = null;
        refreshInFlight = null;
      }
      revokeRefreshToken(refreshToken);
    },
    clear() {
      epoch += 1;
      const refreshToken = tokens?.refresh;
      if (account) writeStoredTokens(account, null);
      tokens = null;
      account = null;
      refreshInFlight = null;
      revokeRefreshToken(refreshToken);
    },
  };

  return session;
}

export function apiErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError) return cause.message || fallback;
  if (cause instanceof Error) return cause.message;
  return fallback;
}
