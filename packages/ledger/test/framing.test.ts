import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHUNK_SIZE, MAX_CHUNKS, MAX_ENVELOPE_BYTES } from "@gram/protocol";
import { LedgerError, joinChunks, splitChunks } from "../src/index.js";

describe("HCS chunk framing", () => {
  it("splits at the spec chunk size and respects max chunks", () => {
    const payload = new Uint8Array(CHUNK_SIZE + 3);
    payload.fill(7);
    const chunks = splitChunks(payload);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.length).toBe(CHUNK_SIZE);
    expect(chunks[1]?.length).toBe(3);
    expect(joinChunks(chunks)).toEqual(payload);
  });

  it("accepts a max-size inline envelope and rejects one byte more", () => {
    const max = new Uint8Array(MAX_ENVELOPE_BYTES);
    expect(splitChunks(max)).toHaveLength(MAX_CHUNKS);
    expect(() => splitChunks(new Uint8Array(MAX_ENVELOPE_BYTES + 1))).toThrow(LedgerError);
  });

  it("rejects empty payloads", () => {
    expect(() => splitChunks(new Uint8Array())).toThrow(LedgerError);
  });

  it("round-trips random payloads within the inline cap", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: MAX_ENVELOPE_BYTES }), (payload) => {
        const chunks = splitChunks(payload);
        expect(chunks.length).toBeGreaterThanOrEqual(1);
        expect(chunks.length).toBeLessThanOrEqual(MAX_CHUNKS);
        for (const chunk of chunks) {
          expect(chunk.length).toBeGreaterThan(0);
          expect(chunk.length).toBeLessThanOrEqual(CHUNK_SIZE);
        }
        expect(joinChunks(chunks)).toEqual(payload);
      }),
      { numRuns: 200 },
    );
  });
});
