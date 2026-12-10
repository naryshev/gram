/** Raw HCS span: both ends are positive safe integers and `firstSeq <= lastSeq`. */
export function isValidLedgerSpan(firstSeq: number, lastSeq: number): boolean {
  return (
    Number.isSafeInteger(firstSeq) &&
    Number.isSafeInteger(lastSeq) &&
    firstSeq >= 1 &&
    lastSeq >= firstSeq
  );
}
