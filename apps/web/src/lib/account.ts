import type { AccountId } from "@gram/protocol";

/** Gram deployment accepts only shard 0, realm 0. §4.2 */
const ACCOUNT = /^0\.0\.(0|[1-9][0-9]*)$/;
const INT64_MAX = 9223372036854775807n;

export const EVM_ACCOUNT_MESSAGE =
  "Native Hedera 0.0.x account IDs only. 0x EVM addresses are not supported.";

export const INVALID_ACCOUNT_MESSAGE =
  "Enter a native Hedera account ID in the form 0.0.<number>.";

export type AccountParse =
  | { ok: true; accountId: AccountId }
  | { ok: false; code: "evm" | "invalid"; message: string };

function looksLikeEvmAddress(value: string): boolean {
  return /^0x/i.test(value);
}

/**
 * Parse a UI or wallet account string. Rejects `0x…` EVM addresses with a
 * dedicated error and never converts them to a `0.0.x` ID.
 */
export function parseAccountId(raw: string): AccountParse {
  const value = raw.trim();
  if (value.length === 0) {
    return { ok: false, code: "invalid", message: INVALID_ACCOUNT_MESSAGE };
  }
  if (looksLikeEvmAddress(value)) {
    return { ok: false, code: "evm", message: EVM_ACCOUNT_MESSAGE };
  }
  if (!ACCOUNT.test(value)) {
    return { ok: false, code: "invalid", message: INVALID_ACCOUNT_MESSAGE };
  }
  const num = value.slice(4);
  if (num.length > 19 || BigInt(num) > INT64_MAX) {
    return { ok: false, code: "invalid", message: INVALID_ACCOUNT_MESSAGE };
  }
  return { ok: true, accountId: value };
}

export function isGramAccountId(value: string): value is AccountId {
  return parseAccountId(value).ok;
}
