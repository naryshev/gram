import { describe, expect, it } from "vitest";
import {
  MAX_ENUMERATED_GAPS,
  contiguousCursor,
  detectSequenceGapRanges,
  detectSequenceGaps,
  hasSequenceGap,
} from "../src/index.js";

describe("raw sequence gap detection", () => {
  it("does not treat an interleaved span as filling a hole", () => {
    // A occupies 2 and 4; 3 is present as B. No hole.
    expect(detectSequenceGaps([2, 3, 4], 1)).toEqual([]);
    expect(contiguousCursor([2, 3, 4], 1)).toBe(4);
    // Missing 3 is a hole even though A's span covers it.
    expect(detectSequenceGaps([2, 4], 1)).toEqual([3]);
    expect(hasSequenceGap([2, 4], 1)).toBe(true);
    expect(contiguousCursor([2, 4], 1)).toBe(2);
  });

  it("starts from afterSequence and ignores earlier rows", () => {
    expect(detectSequenceGaps([1, 2, 4], 2)).toEqual([3]);
    expect(contiguousCursor([1, 2, 3], 0)).toBe(3);
    expect(contiguousCursor([], 5)).toBe(5);
  });

  it("represents a huge hole as one range and caps enumerated gaps", () => {
    const ranges = detectSequenceGapRanges([1, 1_000_000], 0);
    expect(ranges).toEqual([{ start: 2, end: 999_999 }]);
    const enumerated = detectSequenceGaps([1, 1_000_000], 0);
    expect(enumerated).toHaveLength(MAX_ENUMERATED_GAPS);
    expect(enumerated[0]).toBe(2);
    expect(enumerated[enumerated.length - 1]).toBe(2 + MAX_ENUMERATED_GAPS - 1);
  });

  it("finds a max-safe-integer hole without walking the missing sequences", () => {
    const started = Date.now();
    const ranges = detectSequenceGapRanges([1, Number.MAX_SAFE_INTEGER], 0);
    expect(Date.now() - started).toBeLessThan(50);
    expect(ranges).toEqual([{ start: 2, end: Number.MAX_SAFE_INTEGER - 1 }]);
  });
});
