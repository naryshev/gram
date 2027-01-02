/**
 * User-facing copy for wallet search failures. Never shows raw error text such
 * as "Wallet lookup failed (500)" or "Failed to fetch".
 */
export const WALLET_SEARCH_UNAVAILABLE =
  "Wallet search is unavailable right now. Try again.";
export const WALLET_SEARCH_RATE_LIMITED =
  "Too many searches. Wait a moment, then try again.";
export const WALLET_SEARCH_SIGNED_OUT =
  "Wallet search needs you to be signed in. Reconnect your wallet, then try again.";
export const WALLET_SEARCH_OFFLINE =
  "Can't reach wallet search. Check your connection, then try again.";

export function walletSearchErrorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const status = /\((\d{3})\)\s*$/.exec(message)?.[1];
  if (status === "401" || status === "403") return WALLET_SEARCH_SIGNED_OUT;
  if (status === "429") return WALLET_SEARCH_RATE_LIMITED;
  if (status && /^5\d\d$/.test(status)) return WALLET_SEARCH_UNAVAILABLE;
  if (cause instanceof TypeError || /failed to fetch|networkerror|load failed|network request failed/i.test(message)) {
    return WALLET_SEARCH_OFFLINE;
  }
  return WALLET_SEARCH_UNAVAILABLE;
}
