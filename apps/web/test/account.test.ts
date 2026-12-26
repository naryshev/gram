import { describe, expect, it } from "vitest";
import {
  EVM_ACCOUNT_MESSAGE,
  INVALID_ACCOUNT_MESSAGE,
  parseAccountId,
} from "../src/lib/account.js";

describe("parseAccountId", () => {
  it("accepts native 0.0.<num> accounts", () => {
    expect(parseAccountId("0.0.0")).toEqual({ ok: true, accountId: "0.0.0" });
    expect(parseAccountId("0.0.12345")).toEqual({ ok: true, accountId: "0.0.12345" });
    expect(parseAccountId("  0.0.99120481  ")).toEqual({ ok: true, accountId: "0.0.99120481" });
  });

  it("rejects 0x EVM addresses with a dedicated message", () => {
    for (const value of [
      "0x52908400098527886E0F7030069857D2E4169EE7",
      "0xabc",
      "0X52908400098527886E0F7030069857D2E4169EE7",
    ]) {
      expect(parseAccountId(value)).toEqual({
        ok: false,
        code: "evm",
        message: EVM_ACCOUNT_MESSAGE,
      });
    }
  });

  it("rejects other spellings, aliases, and oversize numbers", () => {
    for (const value of [
      "0.0.01",
      "1.0.123",
      "0.1.123",
      "0.0.123-abc",
      "0.0.9223372036854775808",
      "maya.hbar",
      "",
    ]) {
      expect(parseAccountId(value)).toMatchObject({
        ok: false,
        code: "invalid",
        message: INVALID_ACCOUNT_MESSAGE,
      });
    }
  });
});
