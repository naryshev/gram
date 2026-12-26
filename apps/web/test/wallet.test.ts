import { describe, expect, it } from "vitest";
import { assertMainnetSession, connectWallet } from "../src/adapters/chain-wallet.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { normalizeWalletSignature } from "../src/lib/signature.js";
import { tinybarsToHbar } from "../src/lib/mirror.js";
import { parseSignerAccountId } from "../src/adapters/wallet-connect.js";
import { parseHbarToTinybars } from "../src/lib/hbar.js";
import { directoryTopicId } from "../src/lib/config.js";

describe("wallet adapter boundary", () => {
  it("rejects a wallet session that returns a 0x EVM address", async () => {
    const connector = {
      async connect() {
        return createMemorySession({
          accountId: "0x52908400098527886E0F7030069857D2E4169EE7",
        });
      },
      async restore() {
        return null;
      },
    };
    await expect(connectWallet(connector)).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
  });

  it("rejects a non-mainnet session", () => {
    expect(() =>
      assertMainnetSession(
        createMemorySession({
          accountId: "0.0.123",
          network: "testnet",
        }),
      ),
    ).toThrow(/mainnet/);
  });

  it("normalizes wallet hex and standard base64 to unpadded base64url", () => {
    expect(normalizeWalletSignature("010203")).toBe("AQID");
    expect(normalizeWalletSignature("AQIDBA==")).toBe("AQIDBA");
    expect(normalizeWalletSignature("AQIDBA")).toBe("AQIDBA");
  });

  it("keeps an unpadded base64url signature even when its alphabet is hex", () => {
    expect(normalizeWalletSignature("abcd")).toBe("abcd");
  });

  it("rejects a non-mainnet HIP-30 signer and accepts hedera:mainnet:0.0.x", () => {
    expect(parseSignerAccountId("hedera:testnet:0.0.1234").ok).toBe(false);
    expect(parseSignerAccountId("hedera:mainnet:0.0.1234")).toEqual({
      ok: true,
      accountId: "0.0.1234",
    });
    expect(parseSignerAccountId("0x52908400098527886E0F7030069857D2E4169EE7").ok).toBe(false);
  });

  it("parses HBAR strings to exact tinybars and rejects unsafe amounts", () => {
    expect(parseHbarToTinybars("1.00000001")).toEqual({ ok: true, tinybars: 100_000_001n });
    expect(parseHbarToTinybars("1.000000001").ok).toBe(false);
    expect(parseHbarToTinybars("0").ok).toBe(false);
    expect(parseHbarToTinybars("1e2").ok).toBe(false);
  });

  it("converts mirror tinybars to an exact HBAR string", () => {
    expect(tinybarsToHbar(250_000_000n)).toBe("2.5");
    expect(tinybarsToHbar(9_007_199_254_740_993n)).toBe("90071992.54740993");
  });

  it("ignores a directory topic that is not a 0.0.x id", () => {
    expect(directoryTopicId()).toBeNull();
  });
});
