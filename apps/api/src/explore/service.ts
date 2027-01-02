import { and, eq, sql } from "drizzle-orm";
import {
  ErrorCode,
  isAccountId,
  type ExploreServer,
  type ExploreServersQuery,
  type ExploreServersResponse,
  type ExploreWallet,
  type ExploreWalletFilter,
  type ExploreWalletsQuery,
  type ExploreWalletsResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { devices, walletDirectory } from "../db/schema.js";
import { HttpError } from "../errors.js";
import {
  decodeServerCursor,
  decodeWalletCursor,
  encodeCursor,
  escapeLikePattern,
} from "./cursor.js";
import type { MirrorAccount, MirrorFetcher } from "./mirror.js";
import { MirrorHttpError } from "./mirror.js";

const NFT_LOOKUP_LIMIT = 20;

const HBAR_SUFFIX_RE = /\.(?:hbar|\u210f|\u0127)$/i;

export function normalizeHandle(raw: string): string {
  return raw.normalize("NFC").trim().toLowerCase().normalize("NFC");
}

/** Exact handle first, followed by equivalent suffixed forms. Bare and suffixed names are distinct. */
export function handleLookupCandidates(raw: string): string[] {
  const exact = normalizeHandle(raw);
  if (exact.length === 0) return [];
  const out = new Set<string>([exact]);
  if (HBAR_SUFFIX_RE.test(exact)) {
    const stem = exact.replace(HBAR_SUFFIX_RE, "");
    if (stem.length > 0) {
      out.add(`${stem}.hbar`);
      out.add(`${stem}.\u210f`);
      out.add(`${stem}.\u0127`);
    }
  }
  return [...out];
}

interface HandleRow extends Record<string, unknown> {
  account: string;
  handle: string | null;
  avatar_url: string | null;
  hbar_balance_tinybar: string | null;
  nft_token_ids: string[] | null;
  is_contract: boolean;
  last_active_at: Date | string | null;
  indexed_at: Date | string;
}

const storedHandle = sql`normalize(lower(normalize(w.handle, NFC)), NFC)`;

async function preferredHandleMatches(db: Database, handle: string): Promise<HandleRow[]> {
  const candidates = handleLookupCandidates(handle);
  if (candidates.length === 0) return [];
  const rows = [...await db.execute<HandleRow>(sql`
    SELECT w.account, w.handle, w.avatar_url, w.hbar_balance_tinybar, w.nft_token_ids,
           w.is_contract, w.last_active_at, w.indexed_at
    FROM wallet_directory w
    WHERE ${storedHandle} IN (${sql.join(candidates.map((candidate) => sql`${candidate}`), sql`, `)})
  `)];
  const exact = rows.filter((row) => row.handle !== null && normalizeHandle(row.handle) === candidates[0]);
  return exact.length > 0 ? exact : rows;
}

function searchLikePatterns(q: string): string[] {
  const trimmed = normalizeHandle(q);
  if (trimmed.length === 0) return [];
  const patterns = new Set<string>([`%${escapeLikePattern(trimmed)}%`]);
  if (HBAR_SUFFIX_RE.test(trimmed)) {
    const stem = trimmed.replace(HBAR_SUFFIX_RE, "");
    if (stem.length > 0) {
      patterns.add(`%${escapeLikePattern(stem)}.hbar%`);
      patterns.add(`%${escapeLikePattern(stem)}.\u210f%`);
      patterns.add(`%${escapeLikePattern(stem)}.\u0127%`);
    }
  }
  return [...patterns];
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]+$/;

export interface WalletDirectoryRow {
  account: string;
  handle: string | null;
  avatarUrl: string | null;
  hbarBalanceTinybar: string | null;
  nftTokenIds: string[];
  isContract: boolean;
  lastActiveAt: Date | null;
  indexedAt: Date;
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function asDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function asUtcTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value.toISOString();
}

export function isFresh(indexedAt: Date, ttlMs: number, now = new Date()): boolean {
  return now.getTime() - indexedAt.getTime() < ttlMs;
}

export function isZeroBalance(balance: string | null): boolean {
  return balance === null || balance === "0";
}

async function accountOnGram(db: Database, account: string): Promise<boolean> {
  const rows = await db
    .select({ account: devices.account })
    .from(devices)
    .where(and(eq(devices.account, account), eq(devices.status, "active")))
    .limit(1);
  return rows.length > 0;
}

export function toExploreWallet(row: WalletDirectoryRow, onGram: boolean): ExploreWallet {
  return {
    account: row.account,
    onGram,
    handle: row.handle,
    avatarUrl: row.avatarUrl,
    hbarBalanceTinybar: row.hbarBalanceTinybar,
    nftTokenIds: row.nftTokenIds,
    lastActiveAt: iso(row.lastActiveAt),
    indexedAt: row.indexedAt.toISOString(),
  };
}

export async function upsertWalletDirectory(
  db: Database,
  input: {
    account: string;
    handle?: string | null;
    avatarUrl?: string | null;
    hbarBalanceTinybar: string | null;
    nftTokenIds: string[];
    isContract: boolean;
    lastActiveAt: Date | null;
    indexedAt?: Date;
  },
): Promise<WalletDirectoryRow> {
  const indexedAt = input.indexedAt ?? new Date();
  const existing = await db
    .select()
    .from(walletDirectory)
    .where(eq(walletDirectory.account, input.account))
    .limit(1);
  const previous = existing[0];
  const handle = input.handle === undefined ? (previous?.handle ?? null) : input.handle;
  const avatarUrl = input.avatarUrl === undefined ? (previous?.avatarUrl ?? null) : input.avatarUrl;
  await db
    .insert(walletDirectory)
    .values({
      account: input.account,
      handle,
      avatarUrl,
      hbarBalanceTinybar: input.hbarBalanceTinybar,
      nftTokenIds: input.nftTokenIds,
      isContract: input.isContract,
      lastActiveAt: input.lastActiveAt,
      indexedAt,
    })
    .onConflictDoUpdate({
      target: walletDirectory.account,
      set: {
        handle,
        avatarUrl,
        hbarBalanceTinybar: input.hbarBalanceTinybar,
        nftTokenIds: input.nftTokenIds,
        isContract: input.isContract,
        lastActiveAt: input.lastActiveAt,
        indexedAt,
      },
    });
  return {
    account: input.account,
    handle,
    avatarUrl,
    hbarBalanceTinybar: input.hbarBalanceTinybar,
    nftTokenIds: input.nftTokenIds,
    isContract: input.isContract,
    lastActiveAt: input.lastActiveAt,
    indexedAt,
  };
}

export async function enrichAndUpsertAccount(
  db: Database,
  mirror: MirrorFetcher,
  account: MirrorAccount,
  signal?: AbortSignal,
): Promise<WalletDirectoryRow> {
  const skipEnrich = account.deleted || account.isContract;
  const [nfts, profile] = await Promise.all([
    skipEnrich ? Promise.resolve([]) : mirror.getAccountNfts(account.account, NFT_LOOKUP_LIMIT, signal),
    skipEnrich || !mirror.getProfile
      ? Promise.resolve(null)
      : mirror.getProfile(account.account, signal).catch(() => null),
  ]);
  return upsertWalletDirectory(db, {
    account: account.account,
    ...(profile ? { handle: profile.handle || null, avatarUrl: profile.avatarUrl || null } : {}),
    hbarBalanceTinybar: account.balanceTinybar,
    nftTokenIds: nfts.map((nft) => nft.tokenId),
    isContract: account.isContract,
    lastActiveAt: account.lastActiveAt,
  });
}

interface WalletListRow extends Record<string, unknown> {
  account: string;
  handle: string | null;
  avatar_url: string | null;
  hbar_balance_tinybar: string | null;
  nft_token_ids: string[] | null;
  last_active_at: Date | string | null;
  last_active_at_utc: string | null;
  indexed_at: Date | string;
  on_gram: boolean;
}

function mapWalletListRow(row: WalletListRow): ExploreWallet {
  const indexedAt = asDate(row.indexed_at) ?? new Date(0);
  return {
    account: row.account,
    onGram: Boolean(row.on_gram),
    handle: row.handle,
    avatarUrl: row.avatar_url,
    hbarBalanceTinybar: row.hbar_balance_tinybar,
    nftTokenIds: row.nft_token_ids ?? [],
    lastActiveAt: asUtcTimestamp(row.last_active_at_utc ?? row.last_active_at),
    indexedAt: indexedAt.toISOString(),
  };
}

export async function listExploreWallets(
  db: Database,
  query: ExploreWalletsQuery,
): Promise<ExploreWalletsResponse> {
  const limit = query.limit;
  const filter: ExploreWalletFilter = query.filter;
  const cursor = query.cursor ? decodeWalletCursor(query.cursor) : null;
  const q = normalizeHandle(query.q ?? "");
  const accountPrefix = /^0\.0\.[0-9]+$/.test(q) ? q : null;
  const likePatterns = accountPrefix ? [] : searchLikePatterns(q);
  const preferred = q && !accountPrefix && !isAccountId(q) ? await preferredHandleMatches(db, q) : [];
  if (preferred.length > 1) return { items: [], nextCursor: null };

  const rows = await db.execute<WalletListRow>(sql`
    SELECT
      w.account,
      w.handle,
      w.avatar_url,
      w.hbar_balance_tinybar,
      w.nft_token_ids,
      w.last_active_at,
      CASE
        WHEN w.last_active_at IS NULL THEN NULL
        ELSE to_char(w.last_active_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      END AS last_active_at_utc,
      w.indexed_at,
      EXISTS (
        SELECT 1 FROM devices d
        WHERE d.account = w.account AND d.status = 'active'
      ) AS on_gram
    FROM wallet_directory w
    WHERE w.is_contract = false
      ${preferred.length === 1 ? sql`AND w.account = ${preferred[0]!.account}` : (accountPrefix ? sql`AND w.account LIKE ${accountPrefix + "%"}` : likePatterns.length > 0 ? sql`AND (${sql.join(likePatterns.map((p) => sql`w.account ILIKE ${p} ESCAPE ${"\\"} OR ${storedHandle} ILIKE ${p} ESCAPE ${"\\"}`), sql` OR `)})` : sql``)}
      ${filter === "on_gram" ? sql`AND EXISTS (
        SELECT 1 FROM devices d
        WHERE d.account = w.account AND d.status = 'active'
      )` : sql``}
      ${filter === "named" ? sql`AND w.handle IS NOT NULL AND length(w.handle) > 0` : sql``}
      ${filter === "nft_holders" ? sql`AND cardinality(w.nft_token_ids) > 0` : sql``}
      ${query.tokenId ? sql`AND w.nft_token_ids @> ARRAY[${query.tokenId}]::text[]` : sql``}
      ${
        cursor
          ? cursor.lastActiveAt
            ? sql`AND (
                w.last_active_at < ${cursor.lastActiveAt}::timestamptz
                OR (
                  w.last_active_at = ${cursor.lastActiveAt}::timestamptz
                  AND w.account > ${cursor.account}
                )
                OR w.last_active_at IS NULL
              )`
            : sql`AND w.last_active_at IS NULL AND w.account > ${cursor.account}`
          : sql``
      }
    ORDER BY w.last_active_at DESC NULLS LAST, w.account ASC
    LIMIT ${limit + 1}
  `);

  const page = [...rows];
  const items = page.slice(0, limit).map(mapWalletListRow);
  const extra = page[limit];
  const last = page[limit - 1];
  return {
    items,
    nextCursor:
      extra && last
        ? encodeCursor({
            lastActiveAt: asUtcTimestamp(last.last_active_at_utc ?? last.last_active_at),
            account: last.account,
          })
        : null,
  };
}

async function loadCachedWallet(
  db: Database,
  account: string,
): Promise<WalletDirectoryRow | null> {
  const rows = await db
    .select()
    .from(walletDirectory)
    .where(eq(walletDirectory.account, account))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    account: row.account,
    handle: row.handle,
    avatarUrl: row.avatarUrl,
    hbarBalanceTinybar: row.hbarBalanceTinybar,
    nftTokenIds: row.nftTokenIds ?? [],
    isContract: row.isContract,
    lastActiveAt: row.lastActiveAt,
    indexedAt: row.indexedAt,
  };
}

async function loadCachedHandle(
  db: Database,
  handle: string,
): Promise<WalletDirectoryRow | null> {
  const rows = await preferredHandleMatches(db, handle);
  if (rows.length !== 1) return null;
  const row = [...rows][0];
  if (!row) return null;
  return {
    account: row.account,
    handle: row.handle,
    avatarUrl: row.avatar_url,
    hbarBalanceTinybar: row.hbar_balance_tinybar,
    nftTokenIds: row.nft_token_ids ?? [],
    isContract: row.is_contract,
    lastActiveAt: asDate(row.last_active_at),
    indexedAt: asDate(row.indexed_at) ?? new Date(0),
  };
}

async function refreshFromMirror(
  db: Database,
  mirror: MirrorFetcher,
  account: string,
): Promise<WalletDirectoryRow> {
  // Overlap account and NFT fetches to cut cold profile lookup from 2 sequential RTTs to 1.
  const accountPromise = mirror.getAccount(account);
  const profilePromise = mirror.getProfile
    ? mirror.getProfile(account).catch(() => null)
    : Promise.resolve(null);
  const nftsPromise = mirror.getAccountNfts(account, NFT_LOOKUP_LIMIT).then(
    (nfts) => ({ ok: true as const, nfts }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  let live: MirrorAccount | null;
  try {
    live = await accountPromise;
  } catch (error) {
    if (error instanceof MirrorHttpError) {
      throw new HttpError(502, ErrorCode.INVALID_REQUEST, "mirror node lookup failed");
    }
    throw error;
  }
  if (!live) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
  }
  if (live.deleted) {
    await db.delete(walletDirectory).where(eq(walletDirectory.account, live.account));
    throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
  }
  if (live.isContract) {
    await upsertWalletDirectory(db, {
      account: live.account,
      hbarBalanceTinybar: live.balanceTinybar,
      nftTokenIds: [],
      isContract: true,
      lastActiveAt: live.lastActiveAt,
    });
    throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
  }
  const nftsResult = await nftsPromise;
  if (!nftsResult.ok) {
    if (nftsResult.error instanceof MirrorHttpError) {
      throw new HttpError(502, ErrorCode.INVALID_REQUEST, "mirror node lookup failed");
    }
    throw nftsResult.error;
  }
  const profile = await profilePromise;
  return upsertWalletDirectory(db, {
    account: live.account,
    ...(profile ? { handle: profile.handle || null, avatarUrl: profile.avatarUrl || null } : {}),
    hbarBalanceTinybar: live.balanceTinybar,
    nftTokenIds: nftsResult.nfts.map((nft) => nft.tokenId),
    isContract: live.isContract,
    lastActiveAt: live.lastActiveAt,
  });
}

export async function lookupExploreWallet(
  db: Database,
  mirror: MirrorFetcher,
  accountOrHandle: string,
  cacheTtlMs: number,
): Promise<{ wallet: ExploreWallet }> {
  const raw = accountOrHandle.trim();
  if (EVM_ADDRESS.test(raw) || raw.toLowerCase().startsWith("0x")) {
    throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }

  let cached: WalletDirectoryRow | null = null;
  if (isAccountId(raw)) {
    cached = await loadCachedWallet(db, raw);
  } else {
    cached = await loadCachedHandle(db, raw);
    if (!cached) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
    }
  }

  if (cached && cached.isContract && isFresh(cached.indexedAt, cacheTtlMs)) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
  }

  if (cached && !cached.isContract && isFresh(cached.indexedAt, cacheTtlMs)) {
    return { wallet: toExploreWallet(cached, await accountOnGram(db, cached.account)) };
  }

  const account = cached?.account ?? raw;
  if (!isAccountId(account)) {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
  }
  try {
    const refreshed = await refreshFromMirror(db, mirror, account);
    if (refreshed.isContract) {
      throw new HttpError(404, ErrorCode.NOT_FOUND, "wallet not found");
    }
    return { wallet: toExploreWallet(refreshed, await accountOnGram(db, refreshed.account)) };
  } catch (error) {
    // Serve stale cached profile instead of 502 when Mirror Node is temporarily unavailable.
    if (cached && !cached.isContract && error instanceof HttpError && error.status === 502) {
      return { wallet: toExploreWallet(cached, await accountOnGram(db, cached.account)) };
    }
    throw error;
  }
}

interface ServerListRow extends Record<string, unknown> {
  id: string;
  name: string;
  description: string;
  created_at: Date | string;
  created_at_utc: string;
  member_count: number | string;
  channel_count: number | string;
}

export async function listExploreServers(
  db: Database,
  query: ExploreServersQuery,
): Promise<ExploreServersResponse> {
  const limit = query.limit;
  const cursor = query.cursor ? decodeServerCursor(query.cursor) : null;
  const q = query.q?.trim() ?? "";
  const like = q.length > 0 ? `%${escapeLikePattern(q)}%` : null;

  const rows = await db.execute<ServerListRow>(sql`
    SELECT
      s.id,
      s.name,
      s.description,
      s.created_at,
      to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_utc,
      (
        SELECT count(*)::int FROM server_members m
        WHERE m.server_id = s.id AND m.status = 'member'
      ) AS member_count,
      (
        SELECT count(*)::int FROM channels c
        WHERE c.server_id = s.id
      ) AS channel_count
    FROM servers s
    WHERE s.is_public = true
      ${like ? sql`AND (s.name ILIKE ${like} ESCAPE ${"\\"} OR s.description ILIKE ${like} ESCAPE ${"\\"})` : sql``}
      ${
        cursor
          ? sql`AND (
              s.created_at < ${cursor.createdAt}::timestamptz
              OR (s.created_at = ${cursor.createdAt}::timestamptz AND s.id > ${cursor.id})
            )`
          : sql``
      }
    ORDER BY s.created_at DESC, s.id ASC
    LIMIT ${limit + 1}
  `);

  const page = [...rows];
  const mapped: ExploreServer[] = page.slice(0, limit).map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    memberCount: Number(row.member_count),
    channelCount: Number(row.channel_count),
    createdAt: asUtcTimestamp(row.created_at_utc ?? row.created_at) ?? new Date(0).toISOString(),
  }));
  const extra = page[limit];
  const last = page[limit - 1];
  return {
    items: mapped,
    nextCursor:
      extra && last
        ? encodeCursor({
            createdAt: asUtcTimestamp(last.created_at_utc ?? last.created_at) ?? "",
            id: last.id,
          })
        : null,
  };
}
