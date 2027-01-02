import { EVM_ACCOUNT_MESSAGE, parseAccountId } from "./account.js";
import { tinybarsToHbar } from "./mirror.js";
import { normalizeAvatarUrl } from "./profile.js";

export type ExploreFilter = "all" | "on_gram" | "named" | "nft_holders";

export interface ExploreWalletItem {
  account: string;
  onGram: boolean;
  handle: string | null;
  avatarUrl: string | null;
  hbarBalanceTinybar: string | null;
  nftTokenIds: string[];
  lastActiveAt: string | null;
  indexedAt: string;
}

export interface ExploreWalletView extends ExploreWalletItem {
  hbar: string | null;
}

export interface ExploreWalletsResponse {
  items: ExploreWalletItem[];
  nextCursor: string | null;
}

export interface ExploreServerItem {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  channelCount: number;
  createdAt: string;
}

export interface ExploreServersResponse {
  items: ExploreServerItem[];
  nextCursor: string | null;
}

export type ExploreQueryParse =
  | { ok: true; kind: "account" | "handle"; value: string }
  | { ok: false; code: "evm" | "invalid"; message: string };

export type ExploreFetchResult<T> =
  { ok: true; data: T } | { ok: false; unavailable: true } | { ok: false; notFound: true };

// Accepts the ASCII ".hbar" suffix and the HashPack ".ℏ" (U+210F) / ".ħ" (U+0127) forms.
const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?(?:\.(?:hbar|\u210f|\u0127))?$/i;
const TINYBAR_STRING = /^(0|[1-9][0-9]*)$/;

export const HANDLE_SEARCH_NEEDS_API =
  "Handle search needs the Gram API. Look up a native 0.0.x account, or set VITE_GRAM_API_URL.";

export const DIRECTORY_NEEDS_API =
  "Wallet directory needs the Gram API. Set VITE_GRAM_API_URL to browse indexed wallets. You can still look up a native 0.0.x account on mainnet Mirror Node.";

export const SERVER_DISCOVERY_NEEDS_API =
  "Server discovery needs the Gram API. Set VITE_GRAM_API_URL to browse public servers. Your joined servers stay available on this device.";

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function looksLikeEvm(value: string): boolean {
  return /^0x/i.test(value.trim());
}

/** Parse a Connect search: native 0.0.x, a handle/.hbar name, or a rejected 0x address. */
export function parseExploreQuery(raw: string): ExploreQueryParse {
  const value = raw.trim();
  if (value.length === 0) {
    return {
      ok: false,
      code: "invalid",
      message: "Enter a native 0.0.x account ID or a .hbar handle.",
    };
  }
  if (looksLikeEvm(value)) {
    return { ok: false, code: "evm", message: EVM_ACCOUNT_MESSAGE };
  }
  const account = parseAccountId(value);
  if (account.ok) return { ok: true, kind: "account", value: account.accountId };
  if (HANDLE.test(value) && !value.startsWith("0.")) {
    return { ok: true, kind: "handle", value };
  }
  return {
    ok: false,
    code: "invalid",
    message: "Enter a native 0.0.x account ID or a .hbar handle.",
  };
}

export function parseCollectionFilter(
  raw: string,
):
  { ok: true; accountId: string | null } | { ok: false; code: "evm" | "invalid"; message: string } {
  const value = raw.trim();
  if (value.length === 0) return { ok: true, accountId: null };
  return parseAccountId(value);
}

export function formatExploreBalance(tinybars: string | null): string | null {
  if (tinybars === null) return null;
  if (!TINYBAR_STRING.test(tinybars)) return null;
  try {
    return tinybarsToHbar(BigInt(tinybars));
  } catch {
    return null;
  }
}

function sanitizeNftIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const parsed = parseAccountId(item);
    if (parsed.ok) ids.push(parsed.accountId);
  }
  return ids;
}

/** Drop unsafe explore rows. Avatar URLs must be https; 0x accounts are discarded. */
export function sanitizeExploreWallet(row: unknown): ExploreWalletView | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  if (typeof item.account !== "string") return null;
  const account = parseAccountId(item.account);
  if (!account.ok) return null;
  const tinybars =
    typeof item.hbarBalanceTinybar === "string" && TINYBAR_STRING.test(item.hbarBalanceTinybar)
      ? item.hbarBalanceTinybar
      : item.hbarBalanceTinybar === null
        ? null
        : null;
  return {
    account: account.accountId,
    onGram: item.onGram === true,
    handle: textOrNull(item.handle),
    avatarUrl: normalizeAvatarUrl(item.avatarUrl),
    hbarBalanceTinybar: tinybars,
    nftTokenIds: sanitizeNftIds(item.nftTokenIds),
    lastActiveAt: textOrNull(item.lastActiveAt),
    indexedAt: typeof item.indexedAt === "string" ? item.indexedAt : "",
    hbar: formatExploreBalance(tinybars),
  };
}

export function sanitizeExploreServer(row: unknown): ExploreServerItem | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  if (typeof item.id !== "string" || item.id.trim().length === 0) return null;
  if (typeof item.name !== "string" || item.name.trim().length === 0) return null;
  const memberCount =
    typeof item.memberCount === "number" && Number.isSafeInteger(item.memberCount)
      ? item.memberCount
      : 0;
  const channelCount =
    typeof item.channelCount === "number" && Number.isSafeInteger(item.channelCount)
      ? item.channelCount
      : 0;
  return {
    id: item.id.trim(),
    name: item.name.trim(),
    description: textOrNull(item.description),
    memberCount: Math.max(0, memberCount),
    channelCount: Math.max(0, channelCount),
    createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
  };
}

function unavailableStatus(status: number): boolean {
  return status === 404 || status === 501 || status === 502 || status === 503;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function walletsUrl(
  apiUrl: string,
  options: {
    filter?: ExploreFilter;
    tokenId?: string | null;
    cursor?: string | null;
    q?: string | null;
  },
): string {
  const url = new URL("/v1/explore/wallets", `${apiUrl}/`);
  url.searchParams.set("filter", options.filter ?? "all");
  if (options.q) url.searchParams.set("q", options.q);
  if (options.tokenId) url.searchParams.set("tokenId", options.tokenId);
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  return url.toString();
}

export async function fetchExploreWallets(options: {
  apiUrl: string;
  filter?: ExploreFilter;
  tokenId?: string | null;
  cursor?: string | null;
  q?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ExploreFetchResult<{ items: ExploreWalletView[]; nextCursor: string | null }>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    walletsUrl(options.apiUrl, {
      filter: options.filter,
      tokenId: options.tokenId,
      cursor: options.cursor,
      q: options.q,
    }),
    { signal: options.signal },
  );
  if (unavailableStatus(response.status)) return { ok: false, unavailable: true };
  if (!response.ok) throw new Error(`Wallet directory lookup failed (${response.status})`);
  const body = (await readJson(response)) as ExploreWalletsResponse | null;
  const items = Array.isArray(body?.items)
    ? body.items.flatMap((row) => {
        const sanitized = sanitizeExploreWallet(row);
        return sanitized ? [sanitized] : [];
      })
    : [];
  return {
    ok: true,
    data: {
      items,
      nextCursor: typeof body?.nextCursor === "string" ? body.nextCursor : null,
    },
  };
}

export async function fetchExploreWallet(options: {
  apiUrl: string;
  accountOrHandle: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ExploreFetchResult<ExploreWalletView>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(
    `${options.apiUrl}/v1/explore/wallets/${encodeURIComponent(options.accountOrHandle)}`,
    { signal: options.signal },
  );
  if (response.status === 404) return { ok: false, notFound: true };
  if (unavailableStatus(response.status)) return { ok: false, unavailable: true };
  if (!response.ok) throw new Error(`Wallet lookup failed (${response.status})`);
  const body = await readJson(response);
  const record =
    body && typeof body === "object" && "wallet" in body
      ? (body as { wallet: unknown }).wallet
      : null;
  const sanitized = sanitizeExploreWallet(record);
  if (!sanitized) return { ok: false, unavailable: true };
  return { ok: true, data: sanitized };
}

export async function fetchExploreServers(options: {
  apiUrl: string;
  q?: string;
  cursor?: string | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ExploreFetchResult<{ items: ExploreServerItem[]; nextCursor: string | null }>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = new URL("/v1/explore/servers", `${options.apiUrl}/`);
  url.searchParams.set("q", options.q ?? "");
  if (options.cursor) url.searchParams.set("cursor", options.cursor);
  const response = await fetchImpl(url.toString(), { signal: options.signal });
  if (unavailableStatus(response.status)) return { ok: false, unavailable: true };
  if (!response.ok) throw new Error(`Server directory lookup failed (${response.status})`);
  const body = (await readJson(response)) as ExploreServersResponse | null;
  const items = Array.isArray(body?.items)
    ? body.items.flatMap((row) => {
        const sanitized = sanitizeExploreServer(row);
        return sanitized ? [sanitized] : [];
      })
    : [];
  return {
    ok: true,
    data: {
      items,
      nextCursor: typeof body?.nextCursor === "string" ? body.nextCursor : null,
    },
  };
}

export function walletViewFromLookup(lookup: {
  accountId: string;
  found: boolean;
  hbar: string | null;
  gramDeviceActive: boolean;
}): ExploreWalletView | null {
  if (!lookup.found) return null;
  const account = parseAccountId(lookup.accountId);
  if (!account.ok) return null;
  return {
    account: account.accountId,
    onGram: lookup.gramDeviceActive,
    handle: null,
    avatarUrl: null,
    hbarBalanceTinybar: null,
    nftTokenIds: [],
    lastActiveAt: null,
    indexedAt: "",
    hbar: lookup.hbar,
  };
}
