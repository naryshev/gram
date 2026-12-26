import { describe, expect, it } from "vitest";
import { assertMainnetSession, connectWallet } from "../src/adapters/chain-wallet.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { normalizeWalletSignature } from "../src/lib/signature.js";
import { parseAnnounce } from "../src/lib/announce.js";
import { tinybarsToHbar } from "../src/lib/mirror.js";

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
    expect(normalizeWalletSignature("01020304")).toBe("AQIDBA");
    expect(normalizeWalletSignature("AQIDBA==")).toBe("AQIDBA");
    expect(normalizeWalletSignature("AQIDBA")).toBe("AQIDBA");
  });

  it("rejects directory announces that carry a 0x account", () => {
    const payload = new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        account: "0xabc",
        inbox: "0.0.9",
        deviceId: "139e3940e64b5491",
        keyPackage: "AQID",
      }),
    );
    expect(parseAnnounce(payload)).toBeNull();
  });

  it("converts mirror tinybars to HBAR", () => {
    expect(tinybarsToHbar(250_000_000n)).toBe(2.5);
  });
});
