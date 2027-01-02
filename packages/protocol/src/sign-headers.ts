/** Shared history-backup domain. Crypto builds the unlock text; the wallet adapter checks this header. */
export const HISTORY_BACKUP_HEADER = "gram: history-backup v1";
export const HISTORY_BACKUP_PREFIX = "gram: history-backup v1\n";

/** Embedded app-session grant. Wallet signs the text; a device signs the domain prefix plus the text. */
export const APP_SESSION_HEADER = "gram: app session v1";
export const APP_SESSION_PREFIX = "gram: app session v1\n";

/** User-signed app-session revocation. */
export const APP_SESSION_REVOKE_HEADER = "gram: revoke app session v1";
export const APP_SESSION_REVOKE_PREFIX = "gram: revoke app session v1\n";

/** Server-signed app-session revocation statement. Not a wallet-sign text. */
export const APP_SESSION_SERVICE_REVOKE_HEADER = "gram: service revoke app session v1";
export const APP_SESSION_SERVICE_REVOKE_PREFIX = "gram: service revoke app session v1\n";

/** Printable ASCII (0x20-0x7E) plus LF, and at most 4096 UTF-8 bytes. */
export const WALLET_SIGN_MAX_BYTES = 4096;

export function isWalletSignText(text: string): boolean {
  if (typeof text !== "string") return false;
  if (new TextEncoder().encode(text).length > WALLET_SIGN_MAX_BYTES) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) continue;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}
