import { describe, expect, it, vi } from "vitest";
import { createMirrorClient } from "../src/lib/mirror.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";

describe("mainnet mirror client", () => {
  it("reads a real-shaped account balance and rejects 0x before any request", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("mainnet-public.mirrornode.hedera.com/api/v1/accounts/0.0.55");
      return new Response(
        JSON.stringify({
          account: "0.0.55",
          balance: { balance: 150_000_000 },
          key: { _type: "ED25519", key: "ab" },
        }),
        { status: 200 },
      );
    });
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    await expect(mirror.getAccount("0xabc")).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(mirror.getAccount("0.0.55")).resolves.toMatchObject({
      accountId: "0.0.55",
      hbar: "1.5",
    });
  });
});
