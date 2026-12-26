import { describe, expect, it } from "vitest";
import {
  EVM_ADDRESS_MESSAGE,
  LedgerError,
  isNativeId,
  parseAccountId,
  parseNativeId,
  parseTopicId,
} from "../src/index.js";

describe("native Hedera IDs", () => {
  it("accepts 0.0.<num> including 0 and int64 max", () => {
    expect(parseAccountId("0.0.0")).toBe("0.0.0");
    expect(parseTopicId("0.0.12345")).toBe("0.0.12345");
    expect(parseNativeId("0.0.9223372036854775807")).toBe("0.0.9223372036854775807");
    expect(isNativeId("0.0.1")).toBe(true);
  });

  it("rejects 0x EVM addresses before any other interpretation", () => {
    expect(() => parseAccountId("0x0000000000000000000000000000000000000062")).toThrow(LedgerError);
    try {
      parseAccountId("0xabc");
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerError);
      expect((error as LedgerError).code).toBe("evm_address");
      expect((error as LedgerError).message).toBe(EVM_ADDRESS_MESSAGE);
    }
    expect(() => parseTopicId("0Xdead")).toThrow(EVM_ADDRESS_MESSAGE);
    expect(isNativeId("0x0000000000000000000000000000000000000001")).toBe(false);
  });

  it("rejects aliases, other shards, leading zeros, whitespace, and values above int64", () => {
    for (const value of [
      "0.0.01",
      "0.1.2",
      "1.0.2",
      " 0.0.1",
      "0.0.1 ",
      "hedera:mainnet:0.0.1",
      "0.0.9223372036854775808",
      `0.0.${"9".repeat(20)}`,
      "",
      "0.0.",
    ]) {
      expect(() => parseNativeId(value)).toThrow(LedgerError);
    }
  });
});
