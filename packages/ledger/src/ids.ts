import type { AccountId, TopicId } from "@gram/protocol";
import { LedgerError } from "./errors.js";

/** Gram deployment accepts only shard 0, realm 0. §4.2 */
const NATIVE_ID = /^0\.0\.(0|[1-9][0-9]*)$/;
const INT64_MAX = 9223372036854775807n;

export const EVM_ADDRESS_MESSAGE =
  "Native Hedera 0.0.x IDs only. 0x EVM addresses are not supported.";

export const INVALID_ID_MESSAGE = "Expected a native Hedera ID in the form 0.0.<number>.";

function looksLikeEvmAddress(value: string): boolean {
  return /^0x/i.test(value);
}

/**
 * Parse a native Hedera account or topic ID. Rejects `0x…` EVM addresses
 * before any other check and never converts them to `0.0.x`.
 */
export function parseNativeId(raw: string): AccountId {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new LedgerError("invalid_id", INVALID_ID_MESSAGE);
  }
  if (looksLikeEvmAddress(raw)) {
    throw new LedgerError("evm_address", EVM_ADDRESS_MESSAGE);
  }
  if (!NATIVE_ID.test(raw)) {
    throw new LedgerError("invalid_id", INVALID_ID_MESSAGE);
  }
  const num = raw.slice(4);
  if (num.length > 19 || BigInt(num) > INT64_MAX) {
    throw new LedgerError("invalid_id", INVALID_ID_MESSAGE);
  }
  return raw;
}

export function parseAccountId(raw: string): AccountId {
  return parseNativeId(raw);
}

export function parseTopicId(raw: string): TopicId {
  return parseNativeId(raw);
}

export function isNativeId(value: string): value is AccountId {
  try {
    parseNativeId(value);
    return true;
  } catch {
    return false;
  }
}
