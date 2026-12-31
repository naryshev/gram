import { describe, expect, it } from "vitest";
import * as ledger from "@gram/ledger";

describe("package exports", () => {
  it("resolves @gram/ledger from the built entry", () => {
    expect(ledger.MAINNET_MIRROR_BASE).toBe("https://mainnet.mirrornode.hedera.com/api/v1");
    expect(ledger.CHUNK_REASSEMBLY_TIMEOUT_MS).toBe(5 * 60 * 1000);
    expect(typeof ledger.FakeLedger).toBe("function");
    expect(typeof ledger.ChunkReassembler).toBe("function");
    expect(typeof ledger.createMirrorReader).toBe("function");
    expect(typeof ledger.splitChunks).toBe("function");
    expect(typeof ledger.detectSequenceGaps).toBe("function");
    expect(typeof ledger.parseHederaTransactionId).toBe("function");
    expect(typeof ledger.normalizeMirrorTransactionId).toBe("function");
  });
});
