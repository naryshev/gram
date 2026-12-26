import { LedgerError } from "./errors.js";

/** Inclusive lower bound for HCS sequence numbers. §6.1 */
export const MIN_SEQUENCE = 1;

/**
 * Sequence numbers stay `number`. The mirror parser rejects any value that is
 * not a safe integer in `1` … `2^53−1`.
 */
export function isSafeSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_SEQUENCE;
}

export function parseSequenceNumber(value: unknown): number {
  if (!isSafeSequence(value)) {
    throw new LedgerError(
      "invalid_sequence",
      "HCS sequence numbers must be safe integers in 1 … 2^53−1",
    );
  }
  return value;
}

/**
 * `JSON.parse` rounds integers above `Number.MAX_SAFE_INTEGER`. Scan the raw
 * body so those literals are rejected instead of silently truncated.
 */
export function assertSafeSequenceLiterals(jsonText: string): void {
  const pattern = /"sequence_number"\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  for (const match of jsonText.matchAll(pattern)) {
    const literal = match[1];
    if (literal === undefined) continue;
    if (!/^[1-9][0-9]*$/.test(literal)) {
      throw new LedgerError(
        "invalid_sequence",
        "HCS sequence numbers must be safe integers in 1 … 2^53−1",
      );
    }
    if (literal.length > 16 || BigInt(literal) > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError(
        "invalid_sequence",
        "HCS sequence numbers must be safe integers in 1 … 2^53−1",
      );
    }
  }
}

/** `messageId` is `lastSeq`. §6.1 */
export function messageId(topicId: string, lastSeq: number): string {
  return `${topicId}/${parseSequenceNumber(lastSeq)}`;
}
