import { isAccountId } from "@gram/api-client";

export interface MirrorAccount {
  account: string;
  deleted: boolean;
  isContract: boolean;
  balanceTinybar: string | null;
  lastActiveAt: Date | null;
  alias: string | null;
}

export interface MirrorNft {
  tokenId: string;
}

export interface MirrorTransaction {
  consensusTimestamp: string | null;
  accounts: string[];
}

export class MirrorHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "MirrorHttpError";
    this.status = status;
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}


export interface WalletProfileData {
  handle: string | null;
  avatarUrl: string | null;
}

const HASHPACK_PROFILE_URL = "https://api.hashpack.app/user-profile/get";
const IPFS_HTTPS_GATEWAY = "https://ipfs.io/ipfs/";
const PROFILE_TIMEOUT_MS = 2_500;

const UNSAFE_HANDLE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

function cleanHandle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (UNSAFE_HANDLE_CHARS.test(value)) return null;
  const normalized = value.normalize("NFC").trim();
  if (normalized.length === 0 || normalized.length > 128) return null;
  if (UNSAFE_HANDLE_CHARS.test(normalized)) return null;
  return normalized;
}

function normalizeHttpsAvatar(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  if (trimmed.startsWith("ipfs://")) {
    const cid = trimmed.slice("ipfs://".length).replace(/^ipfs\//, "");
    if (!/^[A-Za-z0-9]{1,128}$/.test(cid)) return null;
    return `${IPFS_HTTPS_GATEWAY}${cid}`;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function parseHashPackProfilePayload(payload: unknown): WalletProfileData | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const username = record.username;
  const picture = record.profilePicture;
  const handle =
    username && typeof username === "object"
      ? cleanHandle((username as Record<string, unknown>).name)
      : cleanHandle(username);
  const avatarUrl =
    picture && typeof picture === "object"
      ? normalizeHttpsAvatar((picture as Record<string, unknown>).thumbUrl)
      : normalizeHttpsAvatar(picture);
  // A successful response with no username is authoritative and clears the stored one.
  return { handle, avatarUrl };
}

export interface MirrorFetcher {
  getAccount(account: string, signal?: AbortSignal): Promise<MirrorAccount | null>;
  getAccountNfts(account: string, limit: number, signal?: AbortSignal): Promise<MirrorNft[]>;
  listAccounts(
    options: { limit: number; order?: "asc" | "desc" },
    signal?: AbortSignal,
  ): Promise<MirrorAccount[]>;
  listRecentTransactions(
    options: { limit: number },
    signal?: AbortSignal,
  ): Promise<MirrorTransaction[]>;
  getProfile?(account: string, signal?: AbortSignal): Promise<WalletProfileData | null>;
}

interface MirrorAccountJson {
  account?: string;
  deleted?: boolean;
  alias?: string | null;
  created_timestamp?: string;
  balance?: { balance?: number | string; timestamp?: string } | number | string | null;
  key?: { _type?: string; key?: string } | null;
}

interface MirrorAccountsJson {
  accounts?: MirrorAccountJson[];
}

interface MirrorNftsJson {
  nfts?: Array<{ token_id?: string; deleted?: boolean }>;
}

interface MirrorTransactionsJson {
  transactions?: Array<{
    consensus_timestamp?: string;
    entity_id?: string | null;
    transfers?: Array<{ account?: string }>;
  }>;
}

const DEFAULT_TIMEOUT_MS = 8_000;

export function tinybarString(value: unknown): string | null {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) return value;
  return null;
}

export function consensusTimestampToDate(value: string | undefined | null): Date | null {
  if (!value) return null;
  const seconds = value.split(".")[0];
  if (!seconds || !/^(0|[1-9][0-9]*)$/.test(seconds)) return null;
  const millis = Number(seconds) * 1000;
  if (!Number.isFinite(millis)) return null;
  return new Date(millis);
}

export function parseMirrorAccount(body: MirrorAccountJson): MirrorAccount | null {
  const account = body.account;
  if (!account || !isAccountId(account)) return null;
  const balanceField = body.balance;
  let balanceTinybar: string | null = null;
  let lastActiveAt: Date | null = consensusTimestampToDate(body.created_timestamp);
  if (balanceField && typeof balanceField === "object") {
    balanceTinybar = tinybarString(balanceField.balance);
    lastActiveAt = consensusTimestampToDate(balanceField.timestamp) ?? lastActiveAt;
  } else {
    balanceTinybar = tinybarString(balanceField);
  }
  const keyType = body.key?._type;
  return {
    account,
    deleted: body.deleted === true,
    isContract: keyType === "ContractID" || keyType === "CONTRACT_ID",
    balanceTinybar,
    lastActiveAt,
    alias: typeof body.alias === "string" && body.alias.length > 0 ? body.alias : null,
  };
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return AbortSignal.any([signal, timeout]);
}

export class HttpMirrorFetcher implements MirrorFetcher {
  private readonly mirrorUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    mirrorUrl: string,
    options: { timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {
    this.mirrorUrl = mirrorUrl.replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async getAccount(account: string, signal?: AbortSignal): Promise<MirrorAccount | null> {
    if (!isAccountId(account)) return null;
    const body = await this.getJson<MirrorAccountJson>(
      `/accounts/${encodeURIComponent(account)}`,
      signal,
    );
    if (body === null) return null;
    return parseMirrorAccount(body);
  }

  async getAccountNfts(
    account: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<MirrorNft[]> {
    if (!isAccountId(account)) return [];
    const body = await this.getJson<MirrorNftsJson>(
      `/accounts/${encodeURIComponent(account)}/nfts?limit=${limit}`,
      signal,
    );
    if (body === null) return [];
    const ids: string[] = [];
    for (const nft of body.nfts ?? []) {
      if (nft.deleted === true) continue;
      if (typeof nft.token_id === "string" && isAccountId(nft.token_id) && !ids.includes(nft.token_id)) {
        ids.push(nft.token_id);
      }
    }
    return ids.map((tokenId) => ({ tokenId }));
  }

  async listAccounts(
    options: { limit: number; order?: "asc" | "desc" },
    signal?: AbortSignal,
  ): Promise<MirrorAccount[]> {
    const params = new URLSearchParams({
      limit: String(options.limit),
      order: options.order ?? "desc",
    });
    const body = await this.getJson<MirrorAccountsJson>(`/accounts?${params.toString()}`, signal);
    if (body === null) return [];
    const accounts: MirrorAccount[] = [];
    for (const row of body.accounts ?? []) {
      const parsed = parseMirrorAccount(row);
      if (parsed) accounts.push(parsed);
    }
    return accounts;
  }

  async listRecentTransactions(
    options: { limit: number },
    signal?: AbortSignal,
  ): Promise<MirrorTransaction[]> {
    const params = new URLSearchParams({
      limit: String(options.limit),
      order: "desc",
    });
    const body = await this.getJson<MirrorTransactionsJson>(
      `/transactions?${params.toString()}`,
      signal,
    );
    if (body === null) return [];
    return (body.transactions ?? []).map((tx) => {
      const accounts = new Set<string>();
      if (typeof tx.entity_id === "string" && isAccountId(tx.entity_id)) {
        accounts.add(tx.entity_id);
      }
      for (const transfer of tx.transfers ?? []) {
        if (typeof transfer.account === "string" && isAccountId(transfer.account)) {
          accounts.add(transfer.account);
        }
      }
      return {
        consensusTimestamp: tx.consensus_timestamp ?? null,
        accounts: [...accounts],
      };
    });
  }

  async getProfile(account: string, signal?: AbortSignal): Promise<WalletProfileData | null> {
    if (!isAccountId(account)) return null;
    try {
      const response = await this.fetchImpl(HASHPACK_PROFILE_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ accountId: account, network: "mainnet" }),
        redirect: "error",
        signal: combineSignals(signal, Math.min(this.timeoutMs, PROFILE_TIMEOUT_MS)),
      });
      if (!response.ok) return null;
      return parseHashPackProfilePayload(await response.json());
    } catch {
      return null;
    }
  }

  private async getJson<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    const response = await this.fetchImpl(`${this.mirrorUrl}${path}`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: combineSignals(signal, this.timeoutMs),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new MirrorHttpError(
        response.status,
        `mirror request failed with HTTP ${response.status}`,
      );
    }
    return (await response.json()) as T;
  }
}
