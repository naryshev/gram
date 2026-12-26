import { parseAccountId } from "./account.js";

export const HASHPACK_PROFILE_URL = "https://api.hashpack.app/user-profile/get";
export const KABILA_PROFILE_URL = "https://labs.kabila.app/api/users";
export const IPFS_HTTPS_GATEWAY = "https://ipfs.io/ipfs/";

/** Display-only wallet profile. Never used as identity. */
export interface WalletProfile {
  accountId: string;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  /** Wallet that supplied the customization, e.g. HashPack, Kabila, Blade. */
  sourceWallet: string;
}

export interface WalletProfileView {
  accountId: string;
  displayName: string;
  avatarUrl: string | null;
  bio: string | null;
  sourceWallet: string | null;
  source: "wallet" | "fallback";
}

export interface WalletProfileProvider {
  readonly id: string;
  readonly walletName: string;
  getProfile(accountId: string, fetchImpl?: typeof fetch): Promise<WalletProfile | null>;
}

function textField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Accept https images. Convert ipfs:// CIDs to an https gateway URL. */
export function normalizeAvatarUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("ipfs://")) {
    const cid = trimmed.slice("ipfs://".length).replace(/^ipfs\//, "");
    if (!/^[A-Za-z0-9]+$/.test(cid)) return null;
    return `${IPFS_HTTPS_GATEWAY}${cid}`;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function profileOrNull(
  accountId: string,
  sourceWallet: string,
  displayName: string | null,
  avatarUrl: string | null,
  bio: string | null,
): WalletProfile | null {
  if (displayName === null && avatarUrl === null && bio === null) return null;
  return { accountId, displayName, avatarUrl, bio, sourceWallet };
}

export function parseHashPackProfile(accountId: string, payload: unknown): WalletProfile | null {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok || payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const username = record.username;
  const picture = record.profilePicture;
  const displayName =
    username !== null && typeof username === "object"
      ? textField((username as Record<string, unknown>).name)
      : textField(username);
  const avatarUrl =
    picture !== null && typeof picture === "object"
      ? normalizeAvatarUrl((picture as Record<string, unknown>).thumbUrl)
      : normalizeAvatarUrl(picture);
  return profileOrNull(parsed.accountId, "HashPack", displayName, avatarUrl, textField(record.bio));
}

export function parseKabilaProfile(accountId: string, payload: unknown): WalletProfile | null {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok || payload === null || typeof payload !== "object") return null;
  const record = Array.isArray(payload)
    ? payload.find((row) => {
        return (
          row !== null &&
          typeof row === "object" &&
          (row as Record<string, unknown>).idAccount === parsed.accountId
        );
      })
    : payload;
  if (record === null || typeof record !== "object") return null;
  const row = record as Record<string, unknown>;
  if (typeof row.idAccount === "string" && row.idAccount !== parsed.accountId) return null;
  const displayName = textField(row.name) ?? textField(row.alias);
  const avatarUrl = normalizeAvatarUrl(row.image) ?? normalizeAvatarUrl(row.avatar);
  return profileOrNull(
    parsed.accountId,
    "Kabila",
    displayName,
    avatarUrl,
    textField(row.description) ?? textField(row.bio),
  );
}

/** Generic parser for a wallet adapter that already normalized display fields. */
export function parseWalletProfile(
  accountId: string,
  sourceWallet: string,
  payload: unknown,
): WalletProfile | null {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok || payload === null || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  return profileOrNull(
    parsed.accountId,
    sourceWallet,
    textField(record.displayName) ?? textField(record.name) ?? textField(record.alias),
    normalizeAvatarUrl(record.avatarUrl) ??
      normalizeAvatarUrl(record.avatar) ??
      normalizeAvatarUrl(record.image) ??
      normalizeAvatarUrl(record.pfp),
    textField(record.bio) ?? textField(record.description),
  );
}

export function viewProfile(accountId: string, profile: WalletProfile | null): WalletProfileView {
  const parsed = parseAccountId(accountId);
  const id = parsed.ok ? parsed.accountId : accountId;
  if (profile && profile.accountId === id && (profile.displayName || profile.avatarUrl)) {
    return {
      accountId: id,
      displayName: profile.displayName ?? id,
      avatarUrl: profile.avatarUrl,
      bio: profile.bio,
      sourceWallet: profile.sourceWallet,
      source: "wallet",
    };
  }
  return {
    accountId: id,
    displayName: id,
    avatarUrl: null,
    bio: profile?.accountId === id ? profile.bio : null,
    sourceWallet: null,
    source: "fallback",
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createHashPackProfileProvider(): WalletProfileProvider {
  return {
    id: "hashpack",
    walletName: "HashPack",
    async getProfile(accountId, fetchImpl = fetch) {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) return null;
      try {
        const response = await fetchImpl(HASHPACK_PROFILE_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId: parsed.accountId, network: "mainnet" }),
        });
        if (!response.ok) return null;
        return parseHashPackProfile(parsed.accountId, await readJson(response));
      } catch {
        return null;
      }
    },
  };
}

export function createKabilaProfileProvider(): WalletProfileProvider {
  return {
    id: "kabila",
    walletName: "Kabila",
    async getProfile(accountId, fetchImpl = fetch) {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) return null;
      try {
        const response = await fetchImpl(`${KABILA_PROFILE_URL}/${parsed.accountId}`);
        if (!response.ok) return null;
        return parseKabilaProfile(parsed.accountId, await readJson(response));
      } catch {
        return null;
      }
    },
  };
}

export function createStaticProfileProvider(
  walletName: string,
  profiles: Record<string, Omit<WalletProfile, "accountId" | "sourceWallet">>,
): WalletProfileProvider {
  return {
    id: walletName.toLowerCase(),
    walletName,
    async getProfile(accountId) {
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) return null;
      const row = profiles[parsed.accountId];
      if (!row) return null;
      return profileOrNull(
        parsed.accountId,
        walletName,
        row.displayName,
        row.avatarUrl,
        row.bio,
      );
    },
  };
}

/**
 * Resolve display-only profile metadata from every registered wallet source.
 * Lookups run only for a validated `0.0.<num>` account. The first source that
 * returns a display name or avatar wins; otherwise the UI falls back to the ID.
 */
export async function resolveWalletProfile(
  accountId: string,
  providers: readonly WalletProfileProvider[],
  fetchImpl: typeof fetch = fetch,
): Promise<WalletProfile | null> {
  const parsed = parseAccountId(accountId);
  if (!parsed.ok) return null;
  for (const provider of providers) {
    const profile = await provider.getProfile(parsed.accountId, fetchImpl);
    if (profile && (profile.displayName || profile.avatarUrl)) return profile;
  }
  return null;
}

export function defaultProfileProviders(
  extra: readonly WalletProfileProvider[] = [],
): WalletProfileProvider[] {
  // HashPack publishes an unauthenticated profile lookup. Kabila's per-account
  // GET currently 500s, so Kabila/Blade customizations arrive through the
  // wallet adapter `readProfile` hook (or a later working public API).
  return [...extra, createHashPackProfileProvider()];
}
