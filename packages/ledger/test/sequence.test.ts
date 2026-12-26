import { describe, expect, it } from "vitest";
import {
  LedgerError,
  assertSafeSequenceLiterals,
  isSafeSequence,
  messageId,
  parseSequenceNumber,
} from "../src/index.js";

describe("sequence numbers", () => {
  it("keeps sequences as numbers and accepts 1 … 2^53−1", () => {
    expect(parseSequenceNumber(1)).toBe(1);
    expect(parseSequenceNumber(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(isSafeSequence(42)).toBe(true);
    expect(typeof parseSequenceNumber(7)).toBe("number");
  });

  it("rejects non-integers, zero, negatives, and values that are not safe integers", () => {
    for (const value of [
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      "1",
      null,
      undefined,
    ]) {
      expect(isSafeSequence(value)).toBe(false);
      expect(() => parseSequenceNumber(value)).toThrow(LedgerError);
    }
  });

  it("rejects JSON sequence literals that JSON.parse would round", () => {
    expect(() => assertSafeSequenceLiterals('{"sequence_number":9007199254740993}')).toThrow(
      LedgerError,
    );
    expect(() => assertSafeSequenceLiterals('{"sequence_number":0}')).toThrow(LedgerError);
    expect(() => assertSafeSequenceLiterals('{"sequence_number":1.5}')).toThrow(LedgerError);
    expect(() => assertSafeSequenceLiterals('{"sequence_number":1}')).not.toThrow();
  });

  it("keys messageId by lastSeq", () => {
    expect(messageId("0.0.9", 4)).toBe("0.0.9/4");
  });
});
