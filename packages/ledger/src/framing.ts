import { CHUNK_SIZE, MAX_CHUNKS, type Bytes } from "@gram/protocol";
import { copyBytes } from "./bytes.js";
import { LedgerError } from "./errors.js";

export interface FrameOptions {
  chunkSize?: number;
  maxChunks?: number;
}

/**
 * Split a payload into HCS chunks. Defaults match the relay:
 * `setChunkSize(1024)` and `setMaxChunks(6)` (§6.1).
 */
export function splitChunks(payload: Bytes, options: FrameOptions = {}): Bytes[] {
  const chunkSize = options.chunkSize ?? CHUNK_SIZE;
  const maxChunks = options.maxChunks ?? MAX_CHUNKS;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new LedgerError("malformed", "chunkSize must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 1) {
    throw new LedgerError("malformed", "maxChunks must be a positive safe integer");
  }
  if (payload.length === 0) {
    throw new LedgerError("malformed", "empty payloads are not submitted");
  }
  const total = Math.ceil(payload.length / chunkSize);
  if (total > maxChunks) {
    throw new LedgerError(
      "oversize",
      `payload needs ${total} chunks; max is ${maxChunks} × ${chunkSize} bytes`,
    );
  }
  const chunks: Bytes[] = [];
  for (let offset = 0; offset < payload.length; offset += chunkSize) {
    chunks.push(copyBytes(payload, offset, Math.min(offset + chunkSize, payload.length)));
  }
  return chunks;
}

export function joinChunks(chunks: readonly Bytes[]): Bytes {
  let size = 0;
  for (const chunk of chunks) size += chunk.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
