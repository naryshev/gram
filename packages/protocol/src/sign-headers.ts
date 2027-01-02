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

/**
 * Known wallet-sign headers. App and business headers live here so every other
 * domain signer can refuse them, and those signers can refuse the others.
 */
export const WALLET_SIGN_KNOWN_HEADERS = [
  "gram: sign in and link device",
  "gram: link device",
  "gram: revoke device",
  "gram: manage devices v: 1",
  "Gram: reset this device",
  HISTORY_BACKUP_HEADER,
  APP_SESSION_HEADER,
  APP_SESSION_REVOKE_HEADER,
  "gram: register app v1",
  "gram/app/admin/v1",
  "gram/app/manage/v1",
  "gram/app/keys/revoke-all/v1",
  "gram: register business server device v1",
  "gram/business-devices/revoke-all/v1",
] as const;

const JSON_HEADERS = [
  "gram/app/admin/v1",
  "gram/app/manage/v1",
  "gram/app/keys/revoke-all/v1",
  "gram/business-devices/revoke-all/v1",
] as const;

export function walletSignHeaderOf(text: string): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  for (const header of JSON_HEADERS) {
    if (text.startsWith('["' + header + '"')) return header;
  }
  const first = text.split("\n", 1)[0] ?? "";
  return (WALLET_SIGN_KNOWN_HEADERS as readonly string[]).includes(first) ? first : null;
}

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
