export const MIRROR_BASE = "https://mainnet-public.mirrornode.hedera.com/api/v1";
export const APP_ORIGIN = "https://app.usegram.app";

export function reownProjectId(): string | null {
  const value = import.meta.env.VITE_REOWN_PROJECT_ID;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function directoryTopicId(): string | null {
  const value = import.meta.env.VITE_GRAM_DIRECTORY_TOPIC;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const MISSING_PROJECT_ID_NOTICE =
  "WalletConnect is not configured. Set VITE_REOWN_PROJECT_ID to a Reown project ID before connecting a Hedera wallet.";

export const MISSING_DIRECTORY_NOTICE =
  "Peer discovery needs a mainnet Directory topic. Set VITE_GRAM_DIRECTORY_TOPIC to a 0.0.x topic ID so two wallets can find each other.";
