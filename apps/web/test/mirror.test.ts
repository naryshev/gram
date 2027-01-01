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

  it("lists recent outgoing crypto transfers and rejects a bad account before fetch", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain("/transactions?account.id=0.0.100");
      expect(String(input)).toContain("account.id=0.0.200");
      return new Response(
        JSON.stringify({
          transactions: [
            {
              transaction_id: "0.0.100-1700000000-1",
              nonce: 0,
              result: "SUCCESS",
              consensus_timestamp: "1700000001.000000001",
              transfers: [
                { account: "0.0.100", amount: -100000000 },
                { account: "0.0.200", amount: 100000000 },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    });
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    await expect(mirror.listRecentCryptoTransfers?.("0xabc", "0.0.200", 0)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
    const rows = await mirror.listRecentCryptoTransfers?.("0.0.100", "0.0.200", 1_700_000_000_000);
    expect(rows).toHaveLength(1);
  });

  it("throws when a 200 transaction body is malformed or has only child rows", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({}), { status: 200 }));
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    await expect(mirror.getTransaction("0.0.100@1.2")).rejects.toThrow(/malformed|parent/);
    const childOnly = vi.fn(async () =>
      new Response(
        JSON.stringify({
          transactions: [{ transaction_id: "0.0.100-1-2/1", nonce: 1, result: "SUCCESS", transfers: [] }],
        }),
        { status: 200 },
      ),
    );
    await expect(createMirrorClient(childOnly as unknown as typeof fetch).getTransaction("0.0.100@1.2")).rejects.toThrow(
      /malformed|parent/,
    );
  });

  it("paginates recent transfers and treats a malformed list as an error", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("page=2")) {
        return new Response(
          JSON.stringify({
            transactions: [
              {
                transaction_id: "0.0.100-1700000000-9/1",
                nonce: 1,
                result: "SUCCESS",
                transfers: [
                  { account: "0.0.100", amount: -5 },
                  { account: "0.0.200", amount: 5 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ transactions: [], links: { next: "/api/v1/transactions?page=2" } }), {
        status: 200,
      });
    });
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    const rows = await mirror.listRecentCryptoTransfers?.("0.0.100", "0.0.200", 0);
    expect(rows).toHaveLength(1);
    const bad = createMirrorClient((async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch);
    await expect(bad.listRecentCryptoTransfers?.("0.0.100", "0.0.200", 0)).rejects.toThrow(/malformed/);
  });

  it("does not build a mirror URL for an invalid transaction id", async () => {
    const fetchImpl = vi.fn();
    const mirror = createMirrorClient(fetchImpl as unknown as typeof fetch);
    await expect(mirror.getTransaction("../x")).rejects.toThrow();
    await expect(mirror.getTransaction("0.0.100@1.2?limit=1")).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
