import { describe, expect, it } from "vitest";
import { contiguousCursor, detectSequenceGaps, hasSequenceGap } from "../src/index.js";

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
});
