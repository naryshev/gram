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

  it("honors Retry-After when the mirror node returns 429", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            transactions: [
              {
                transaction_id: "0.0.100-1-2",
                result: "SUCCESS",
                consensus_timestamp: "1.000000002",
                transfers: [],
              },
            ],
          }),
          { status: 200 },
        ),
      );
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    const pending = mirror.getTransaction("0.0.100@1.2");
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ result: "SUCCESS" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("does not build a mirror URL for an invalid transaction id", async () => {
    const fetchImpl = vi.fn();
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    await expect(mirror.getTransaction("../x")).rejects.toThrow();
    await expect(mirror.getTransaction("0.0.100@1.2?limit=1")).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
