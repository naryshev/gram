export { LedgerError } from "./errors.js";
export {
  EVM_ADDRESS_MESSAGE,
  INVALID_ID_MESSAGE,
  isNativeId,
  parseAccountId,
  parseNativeId,
  parseTopicId,
} from "./ids.js";
export {
  MIN_SEQUENCE,
  assertSafeSequenceLiterals,
  isSafeSequence,
  messageId,
  parseSequenceNumber,
} from "./sequence.js";
export { concatBytes, decodeBase64, encodeBase64 } from "./bytes.js";
export { joinChunks, splitChunks, type FrameOptions } from "./framing.js";
export {
  CHUNK_REASSEMBLY_TIMEOUT_MS,
  ChunkReassembler,
  reassembleChunks,
  type ChunkReassemblerOptions,
} from "./reassembler.js";
export { contiguousCursor, detectSequenceGaps, hasSequenceGap } from "./gaps.js";
export { syncTopic, watchTopic, type SyncResult, type WatchOptions } from "./watch.js";
export {
  MAINNET_MIRROR_BASE,
  RestMirrorReader,
  createMirrorReader,
  parseMirrorChunk,
  type MirrorReaderOptions,
} from "./mirror.js";
export { FakeLedger, type FakeLedgerOptions } from "./fake-ledger.js";
export type {
  AccountKey,
  ChunkReader,
  HederaSubmitter,
  MirrorReader,
  RawChunk,
  WalletConnector,
  WalletSession,
} from "./types.js";

export type { AccountId, Bytes, LedgerMessage, TopicId } from "@gram/protocol";
export { CHUNK_SIZE, MAX_CHUNKS, isValidLedgerSpan } from "@gram/protocol";
