/** Shared history-backup domain. Crypto builds the unlock text; the wallet adapter checks this header. */
export const HISTORY_BACKUP_HEADER = "gram: history-backup v1";
export const HISTORY_BACKUP_PREFIX = "gram: history-backup v1\n";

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
