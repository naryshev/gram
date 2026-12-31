import { describe, expect, it, vi } from "vitest";
import {
  EVM_ADDRESS_MESSAGE,
  LedgerError,
  MAINNET_MIRROR_BASE,
  createMirrorReader,
  normalizeMirrorTransactionId,
  parseHederaTransactionId,
  parseMirrorTransactionBody,
  transactionIdsEqual,
} from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Hedera transaction IDs", () => {
  it("normalizes SDK and mirror spellings and rejects 0x identifiers", () => {
    const parsed = parseHederaTransactionId("0.0.100@1700000000.123456789");
    expect(parsed.mirrorId).toBe("0.0.100-1700000000-123456789");
    expect(normalizeMirrorTransactionId("0.0.100@1.2")).toBe("0.0.100-1-2");
    expect(normalizeMirrorTransactionId("0.0.100-1700000000-123456789")).toBe(parsed.mirrorId);
    expect(transactionIdsEqual("0.0.100@1700000000.123456789", "0.0.100-1700000000-123456789")).toBe(
      true,
    );
    expect(() => parseHederaTransactionId("0x52908400098527886E0F7030069857D2E4169EE7")).toThrow(
      /0x EVM/,
    );
    expect(() => parseHederaTransactionId("not-a-tx")).toThrow(LedgerError);
  });

  it("parses a mirror transaction body and drops unsafe transfer amounts", () => {
    const parsed = parseMirrorTransactionBody({
      transactions: [
        {
          transaction_id: "0.0.100-1700000000-123456789",
          result: "SUCCESS",
          consensus_timestamp: "1700000001.000000001",
          charged_tx_fee: 345000,
          transfers: [
            { account: "0.0.100", amount: -100000000 },
            { account: "0.0.200", amount: "100000000" },
            { account: "0.0.3", amount: Number.MAX_SAFE_INTEGER + 2 },
          ],
        },
      ],
    });
    expect(parsed?.result).toBe("SUCCESS");
    expect(parsed?.transfers).toEqual([
      { account: "0.0.100", tinybars: -100000000n },
      { account: "0.0.200", tinybars: 100000000n },
    ]);
  });
});

describe("MirrorReader.getTransaction", () => {
  it("fetches /transactions/{mirrorId} and returns null on 404", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).toBe(`${MAINNET_MIRROR_BASE}/transactions/0.0.100-1-2`);
      return jsonResponse({}, 404);
    });
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getTransaction("0.0.100@1.2")).resolves.toBeNull();
  });

  it("rejects 0x transaction IDs before any request", async () => {
    const fetchImpl = vi.fn();
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getTransaction("0xabc")).rejects.toThrow(/0x EVM/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(EVM_ADDRESS_MESSAGE.length).toBeGreaterThan(0);
  });
});
