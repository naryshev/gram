import { parseAccountId } from "./account.js";

export const MIRROR_BASE = "https://mainnet-public.mirrornode.hedera.com/api/v1";
export const APP_ORIGIN = "https://app.usegram.app";

export function reownProjectId(): string | null {
  const value = import.meta.env.VITE_REOWN_PROJECT_ID;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function directoryTopicId(): string | null {
  const value = import.meta.env.VITE_GRAM_DIRECTORY_TOPIC;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = parseAccountId(value);
  return parsed.ok ? parsed.accountId : null;
}

export function isAllowedBlobOrigin(url: URL): boolean {
  if (url.protocol === "https:") return true;
  return (
    url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")
  );
}

export function isAllowedBlobTransferUrl(raw: string): boolean {
  try {
    return isAllowedBlobOrigin(new URL(raw));
  } catch {
    return false;
  }
}

export function gramApiUrl(): string | null {
  const value = import.meta.env.VITE_GRAM_API_URL;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    if (!isAllowedBlobOrigin(url)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function blobStoreEndpoint(): string | null {
  const value = import.meta.env.VITE_GRAM_BLOB_ENDPOINT;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    if (!isAllowedBlobOrigin(url)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export const MISSING_PROJECT_ID_NOTICE =
  "WalletConnect is not configured. Set VITE_REOWN_PROJECT_ID to a Reown project ID before connecting a Hedera wallet.";

export const MISSING_DIRECTORY_NOTICE =
  "Peer discovery needs a mainnet Directory topic. Set VITE_GRAM_DIRECTORY_TOPIC to a 0.0.x topic ID so two wallets can find each other.";

export const MISSING_BLOB_STORE_NOTICE =
  "Encrypted attachments need a blob store. Set VITE_GRAM_API_URL (or VITE_GRAM_BLOB_ENDPOINT) to the Backend origin before uploading or downloading files.";

export const MISSING_API_NOTICE =
  "The zero-fee relay API is not configured yet. Set VITE_GRAM_API_URL to the Gram Backend origin. You can still sign in with a free wallet connection; Gram will not ask your wallet to pay Create Topic or Submit Message fees.";

export const DEVICE_LIMIT_NOTICE =
  "This account already has 5 active devices. Revoke one before linking another.";

const DOMAIN_RE = /^[a-z0-9.-]{1,253}$/;

export function walletSigninV2Enabled(): boolean {
  const raw = import.meta.env.VITE_WALLET_SIGNIN_V2_ENABLED;
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true";
}

export function walletSigninDomain(): string {
  const raw = import.meta.env.VITE_WALLET_SIGNIN_DOMAIN;
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (DOMAIN_RE.test(norm)) return norm;
  }
  return "app.usegram.app";
}

export function allowedWalletSigninDomains(): readonly string[] {
  return [walletSigninDomain()];
}
