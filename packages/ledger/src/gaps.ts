import { parseSequenceNumber } from "./sequence.js";

export interface SequenceGapRange {
  start: number;
  end: number;
}

/** Cap enumerated missing integers so a huge hole cannot allocate unbounded memory. */
export const MAX_ENUMERATED_GAPS = 1024;

function presentSequences(
  sequences: readonly number[],
  afterSequence: number,
): {
  present: Set<number>;
  max: number;
} {
  const present = new Set<number>();
  let max = afterSequence;
  for (const value of sequences) {
    const seq = parseSequenceNumber(value);
    if (seq > afterSequence) {
      present.add(seq);
      if (seq > max) max = seq;
    }
  }
  return { present, max };
}

/**
 * Missing raw HCS sequence ranges after `afterSequence`.
 * A hole is a sequence with no row. A `[firstSeq, lastSeq]` span does not
 * fill a hole: other messages' chunks may occupy that span (§7.3).
 */
export function detectSequenceGapRanges(
  sequences: readonly number[],
  afterSequence: number,
): SequenceGapRange[] {
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new Error("afterSequence must be a safe integer >= 0");
  }
  const { present, max } = presentSequences(sequences, afterSequence);
  const ranges: SequenceGapRange[] = [];
  let runStart: number | null = null;
  for (let seq = afterSequence + 1; seq <= max; seq++) {
    if (!present.has(seq)) {
      if (runStart === null) runStart = seq;
    } else if (runStart !== null) {
      ranges.push({ start: runStart, end: seq - 1 });
      runStart = null;
    }
  }
  if (runStart !== null) ranges.push({ start: runStart, end: max });
  return ranges;
}

/**
 * Missing raw HCS sequence numbers after `afterSequence`.
 * Enumerates at most {@link MAX_ENUMERATED_GAPS} values; use
 * {@link detectSequenceGapRanges} for unbounded holes.
 */
export function detectSequenceGaps(sequences: readonly number[], afterSequence: number): number[] {
  const gaps: number[] = [];
  for (const range of detectSequenceGapRanges(sequences, afterSequence)) {
    for (let seq = range.start; seq <= range.end; seq++) {
      gaps.push(seq);
      if (gaps.length >= MAX_ENUMERATED_GAPS) return gaps;
    }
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
  return detectSequenceGapRanges(sequences, afterSequence).length > 0;
}
