import type { RawChunk } from "../src/index.js";

export function chunk(
  partial: Partial<RawChunk> & Pick<RawChunk, "sequenceNumber" | "payload">,
): RawChunk {
  return {
    topicId: "0.0.50",
    consensusTimestamp: `1700000000.${String(partial.sequenceNumber).padStart(9, "0")}`,
    initialTransactionId: "tx-a",
    chunkNumber: 1,
    chunkTotal: 1,
    ...partial,
  };
}

export function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function payloadOf(size: number, fill = 1): Uint8Array {
  const out = new Uint8Array(size);
  out.fill(fill);
  return out;
}
