import { LedgerError } from "./errors.js";
import { parseAccountId } from "./ids.js";

const SDK_TX_ID =
  /^(0\.0\.(?:0|[1-9][0-9]*))@(\d+)\.(\d{1,9})(?:\?scheduled)?(?:\/(\d+))?$/;
const MIRROR_TX_ID = /^(0\.0\.(?:0|[1-9][0-9]*))-(\d+)-(\d{1,9})$/;

export interface ParsedTransactionId {
  accountId: string;
  seconds: string;
  nanos: string;
  sdkId: string;
  mirrorId: string;
}

export interface MirrorTransfer {
  account: string;
  tinybars: bigint;
}

export interface MirrorTransactionRecord {
  transactionId: string;
  entityId: string | null;
  consensusTimestamp: string | null;
  result: string | null;
  transfers: MirrorTransfer[];
  chargedTxFeeTinybars: bigint | null;
}

interface MirrorTransactionsResponse {
  transactions?: Array<{
    consensus_timestamp?: string;
    entity_id?: string | null;
    transaction_id?: string;
    result?: string;
    charged_tx_fee?: number | string;
    transfers?: Array<{ account?: string; amount?: number | string }>;
  }>;
}

function looksLikeEvm(value: string): boolean {
  return /0x/i.test(value);
}

/**
 * Parse a Hedera transaction id in SDK (`0.0.x@s.n`) or mirror (`0.0.x-s-n`) form.
 * Rejects `0x` / EVM identifiers before any other check.
 */
export function parseHederaTransactionId(raw: string): ParsedTransactionId {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new LedgerError("malformed", "Transaction ID is required.");
  }
  const value = raw.trim();
  if (looksLikeEvm(value)) {
    throw new LedgerError("evm_address", "Native Hedera transaction IDs only. 0x EVM identifiers are not supported.");
  }
  const sdk = SDK_TX_ID.exec(value);
  const mirror = sdk ? null : MIRROR_TX_ID.exec(value);
  const match = sdk ?? mirror;
  if (!match) {
    throw new LedgerError("malformed", "Expected a Hedera transaction ID in the form 0.0.x@seconds.nanos.");
  }
  const accountId = parseAccountId(match[1] ?? "");
  const seconds = match[2] ?? "";
  const nanos = match[3] ?? "";
  if (!/^[1-9][0-9]*$/.test(seconds) && seconds !== "0") {
    throw new LedgerError("malformed", "Transaction ID timestamp is invalid.");
  }
  return {
    accountId,
    seconds,
    nanos,
    sdkId: `${accountId}@${seconds}.${nanos}`,
    mirrorId: `${accountId}-${seconds}-${nanos}`,
  };
}

/** Mirror REST path form: `0.0.x@s.n` → `0.0.x-s-n`. */
export function normalizeMirrorTransactionId(transactionId: string): string {
  return parseHederaTransactionId(transactionId).mirrorId;
}

export function transactionIdsEqual(left: string, right: string): boolean {
  try {
    return parseHederaTransactionId(left).mirrorId === parseHederaTransactionId(right).mirrorId;
  } catch {
    return false;
  }
}

function parseTinybarsField(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    return BigInt(value);
  }
  return null;
}

export function parseMirrorTransactionBody(body: unknown): MirrorTransactionRecord | null {
  if (!body || typeof body !== "object") return null;
  const rows = (body as MirrorTransactionsResponse).transactions;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows.find((item) => item?.result === "SUCCESS") ?? rows[0];
  if (!row) return null;
  const transfers: MirrorTransfer[] = [];
  for (const transfer of row.transfers ?? []) {
    if (!transfer.account || transfer.amount === undefined) continue;
    if (looksLikeEvm(transfer.account)) continue;
    const tinybars = parseTinybarsField(transfer.amount);
    if (tinybars === null) continue;
    try {
      parseAccountId(transfer.account);
    } catch {
      continue;
    }
    transfers.push({ account: transfer.account, tinybars });
  }
  const fee = parseTinybarsField(row.charged_tx_fee);
  return {
    transactionId: row.transaction_id ?? "",
    entityId: row.entity_id ?? null,
    consensusTimestamp: row.consensus_timestamp ?? null,
    result: row.result ?? null,
    transfers,
    chargedTxFeeTinybars: fee,
  };
}
