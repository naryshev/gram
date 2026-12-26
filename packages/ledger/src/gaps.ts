import { parseSequenceNumber } from "./sequence.js";

/**
 * Missing raw HCS sequence numbers after `afterSequence`.
 * A hole is a sequence with no row. A `[firstSeq, lastSeq]` span does not
 * fill a hole: other messages' chunks may occupy that span (§7.3).
 */
export function detectSequenceGaps(sequences: readonly number[], afterSequence: number): number[] {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("afterSequence must be a safe integer >= 0");
  }
  const present = new Set<number>();
  let max = afterSequence;
  for (const value of sequences) {
    const seq = parseSequenceNumber(value);
    if (seq > afterSequence) {
      present.add(seq);
      if (seq > max) max = seq;
    }
  }
  const gaps: number[] = [];
  for (let seq = afterSequence + 1; seq <= max; seq++) {
    if (!present.has(seq)) gaps.push(seq);
  }
  return gaps;
}

/**
 * Highest sequence `N` such that every integer in `(afterSequence, N]` is
 * present. Stays at `afterSequence` when the next sequence is missing.
 */
export function contiguousCursor(sequences: readonly number[], afterSequence: number): number {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("afterSequence must be a safe integer >= 0");
  }
  const present = new Set<number>();
  for (const value of sequences) {
    const seq = parseSequenceNumber(value);
    if (seq > afterSequence) present.add(seq);
  }
  let cursor = afterSequence;
  while (present.has(cursor + 1)) cursor += 1;
  return cursor;
}

export function hasSequenceGap(sequences: readonly number[], afterSequence: number): boolean {
  return detectSequenceGaps(sequences, afterSequence).length > 0;
}
