/**
 * Both ends are safe integers in `1` … `2^53−1` and `firstSeq <= lastSeq`.
 * A valid span may still contain other messages' chunks (§7.3, v0.3.2).
 */
export function isValidLedgerSpan(firstSeq: number, lastSeq: number): boolean {
  return (
    Number.isSafeInteger(firstSeq) &&
    Number.isSafeInteger(lastSeq) &&
    firstSeq >= 1 &&
    lastSeq >= firstSeq
  );
}
