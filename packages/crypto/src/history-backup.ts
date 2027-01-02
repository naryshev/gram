import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/** Domain tag shown in the wallet prompt and bound into HKDF info. */
export const HISTORY_BACKUP_APP_TAG = "gram/history-backup/v1";
/**
 * First line of the wallet backup message. The adapter accepts only this header.
 * TODO: import HISTORY_BACKUP_HEADER from the shared package (probably @gram/protocol)
 * once #107 merges with that export.
 */
export const HISTORY_BACKUP_HEADER = "gram: history-backup v1";
/** @deprecated Use HISTORY_BACKUP_HEADER. */
export const HISTORY_BACKUP_MESSAGE_HEADER = HISTORY_BACKUP_HEADER;
export const HISTORY_BACKUP_MAX_MESSAGE_BYTES = 4096;
export const HISTORY_BACKUP_WRAP_KEY_HEADER = "gram/history-backup/v1/wrap-key";
export const HISTORY_BACKUP_VERSION = 1;
export const HISTORY_BACKUP_CHUNK_BUCKET = 4096;
export const HISTORY_BACKUP_KEY_CHECK_PLAINTEXT = "gram-history-backup-key-check-v1";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type HistoryBackupNetwork = "mainnet" | "testnet" | "previewnet";

export interface HistoryBackupMessage {
  conversationId: string;
  id?: string;
  from: string;
  sentAt?: string;
  consensusTimestamp?: string;
  topicId?: string;
  seq?: number;
  text?: string;
  [key: string]: unknown;
}

export interface HistoryBackupChunkPlaintext {
  v: 1;
  conversationId: string;
  messages: HistoryBackupMessage[];
}

export class HistoryBackupError extends Error {
  readonly code: "wrong-key" | "tampered" | "malformed" | "unsupported";
  constructor(code: HistoryBackupError["code"], message: string) {
    super(message);
    this.name = "HistoryBackupError";
    this.code = code;
  }
}

/** Forthcoming sign-in v2 prefix. Login messages must keep this start. */
export const HISTORY_BACKUP_LOGIN_PREFIX = "gram: sign in";
/** Device binding messages start with this header. */
export const HISTORY_BACKUP_BINDING_PREFIX = "gram: link device";

function isPrintableBackupText(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === "\n") continue;
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Adapter rule: ASCII, first line exactly `gram: history-backup v1`, and no
 * other line starts with `gram: `.
 */
export function isHistoryBackupUnlockText(
  text: string,
  expected?: { account: string; network: HistoryBackupNetwork; generation?: number; keyId?: string },
): boolean {
  if (typeof text !== "string" || !isPrintableBackupText(text)) return false;
  if (new TextEncoder().encode(text).byteLength > HISTORY_BACKUP_MAX_MESSAGE_BYTES) return false;
  if (!text.startsWith(`${HISTORY_BACKUP_HEADER}\n`)) return false;
  const lines = text.split("\n");
  if (lines[0] !== HISTORY_BACKUP_HEADER) return false;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").startsWith("gram: ")) return false;
  }
  if (expected) {
    if (lines[1] !== `account: ${expected.account}`) return false;
    if (lines[2] !== `network: ${expected.network}`) return false;
    if (expected.generation !== undefined && lines[3] !== `generation: ${expected.generation}`) return false;
    if (expected.keyId !== undefined && lines[4] !== `key-id: ${expected.keyId}`) return false;
  }
  return true;
}

export function assertHistoryBackupUnlockText(
  text: string,
  expected?: { account: string; network: HistoryBackupNetwork; generation?: number; keyId?: string },
): void {
  if (!isHistoryBackupUnlockText(text, expected)) {
    throw new HistoryBackupError("malformed", "backup unlock text is not the fixed history-backup message");
  }
}

/**
 * ASCII backup unlock text. We own this builder. The first line is exactly
 * `gram: history-backup v1`. HashPack's Hedera prefix does not separate login,
 * binding, and backup messages from each other.
 */
export function buildHistoryBackupUnlockText(input: {
  account: string;
  network: HistoryBackupNetwork;
  generation: number;
  keyId: string;
}): string {
  if (!Number.isInteger(input.generation) || input.generation < 1) {
    throw new HistoryBackupError("malformed", "backup generation must be a positive integer");
  }
  if (!/^[0-9a-f]{32}$/.test(input.keyId)) {
    throw new HistoryBackupError("malformed", "backup key id must be 32 hex characters");
  }
  const text = [
    HISTORY_BACKUP_HEADER,
    `account: ${input.account}`,
    `network: ${input.network}`,
    `generation: ${input.generation}`,
    `key-id: ${input.keyId}`,
    "",
    "Signing this message unlocks your encrypted Gram chat history backup.",
    "It does not move funds or authorize any transaction.",
    "Only approve this if you are using Gram.",
  ].join("\n");
  assertHistoryBackupUnlockText(text, input);
  return text;
}

export function buildHistoryBackupWrapKeyText(input: {
  account: string;
  deviceId: string;
  wrapPk: string;
  keyId: string;
}): string {
  const text = [
    HISTORY_BACKUP_WRAP_KEY_HEADER,
    `account: ${input.account}`,
    `device-id: ${input.deviceId}`,
    `wrap-pk: ${input.wrapPk}`,
    `key-id: ${input.keyId}`,
  ].join("\n");
  if (!isPrintableBackupText(text)) {
    throw new HistoryBackupError("malformed", "wrap-key statement must be printable ASCII");
  }
  return text;
}

export function messagePrefixesAreDistinct(messages: string[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    for (let j = 0; j < messages.length; j++) {
      if (i === j) continue;
      const left = messages[i] ?? "";
      const right = messages[j] ?? "";
      if (left.startsWith(right) || right.startsWith(left)) return false;
    }
  }
  return true;
}

export function historyBackupHkdfSalt(): Uint8Array {
  return sha256(textEncoder.encode(`${HISTORY_BACKUP_APP_TAG}/hkdf-salt`));
}

export function historyBackupHkdfInfo(account: string, network: string, message: string): Uint8Array {
  assertHistoryBackupUnlockText(message, {
    account,
    network: network as HistoryBackupNetwork,
  });
  const messageHash = sha256(textEncoder.encode(message));
  return concat([
    textEncoder.encode(`${HISTORY_BACKUP_APP_TAG}/kek|${network}|${account}|`),
    messageHash,
  ]);
}

export function signaturesMatch(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength || left.byteLength === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/**
 * Derive a backup KEK from raw wallet signature bytes. Call only after two
 * signatures of the backup message matched byte for byte.
 */
export function deriveHistoryBackupKek(input: {
  signature: Uint8Array;
  account: string;
  network: string;
  message: string;
}): Uint8Array {
  if (input.signature.byteLength < 64) {
    throw new HistoryBackupError("malformed", "backup signature is too short");
  }
  assertHistoryBackupUnlockText(input.message, {
    account: input.account,
    network: input.network as HistoryBackupNetwork,
  });
  return hkdf(
    sha256,
    input.signature,
    historyBackupHkdfSalt(),
    historyBackupHkdfInfo(input.account, input.network, input.message),
    32,
  );
}

export function generateHistoryBackupKeyId(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(16));
}

export function generateHistoryBackupRecoveryCode(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function deriveHistoryBackupRecoveryKek(input: {
  code: Uint8Array;
  salt: Uint8Array;
  account: string;
}): Uint8Array {
  if (input.code.byteLength !== 32) {
    throw new HistoryBackupError("malformed", "recovery code must be 32 bytes");
  }
  return hkdf(
    sha256,
    input.code,
    input.salt,
    textEncoder.encode(`${HISTORY_BACKUP_APP_TAG}/recovery|${input.account}`),
    32,
  );
}

export function generateHistoryBackupDek(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.byteLength !== 32) {
    throw new HistoryBackupError("malformed", "backup key must be 32 bytes");
  }
  return crypto.subtle.importKey("raw", bufferOf(raw), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function manifestAad(account: string, keyId: string, generation: number, manifestSeq: number): Uint8Array {
  return textEncoder.encode(
    `${HISTORY_BACKUP_APP_TAG}/manifest|${account}|${keyId}|${generation}|${manifestSeq}`,
  );
}

export async function encryptHistoryBackupManifest(input: {
  backupKey: Uint8Array;
  account: string;
  keyId: string;
  generation: number;
  manifestSeq: number;
  chunkCount: number;
  lastIndex: number;
  nextIndex: number;
  skipped?: number[];
  reservations?: Array<{ index: number; owner: string; expiresAt: number }>;
}): Promise<Uint8Array> {
  const plain = textEncoder.encode(
    JSON.stringify({
      v: 1,
      manifestSeq: input.manifestSeq,
      chunkCount: input.chunkCount,
      lastIndex: input.lastIndex,
      nextIndex: input.nextIndex,
      skipped: input.skipped ?? [],
      reservations: input.reservations ?? [],
    }),
  );
  return seal(
    input.backupKey,
    plain,
    manifestAad(input.account, input.keyId, input.generation, input.manifestSeq),
  );
}

export async function decryptHistoryBackupManifest(input: {
  backupKey: Uint8Array;
  account: string;
  keyId: string;
  generation: number;
  manifestSeq: number;
  ciphertext: Uint8Array;
}): Promise<{
  manifestSeq: number;
  chunkCount: number;
  lastIndex: number;
  nextIndex: number;
  skipped: number[];
  reservations: Array<{ index: number; owner: string; expiresAt: number }>;
}> {
  const plain = await open(
    input.backupKey,
    input.ciphertext,
    manifestAad(input.account, input.keyId, input.generation, input.manifestSeq),
  );
  const parsed = JSON.parse(textDecoder.decode(plain)) as {
    v?: number;
    manifestSeq?: number;
    chunkCount?: number;
    lastIndex?: number;
    nextIndex?: number;
    skipped?: number[];
    reservations?: Array<{ index: number; owner: string; expiresAt: number }>;
  };
  const nextIndex = parsed.nextIndex ?? (parsed.lastIndex ?? 0) + 1;
  const skipped = Array.isArray(parsed.skipped) ? parsed.skipped : [];
  const reservations = Array.isArray(parsed.reservations) ? parsed.reservations : [];
  if (
    parsed.v !== 1 ||
    !Number.isInteger(parsed.manifestSeq) ||
    !Number.isInteger(parsed.chunkCount) ||
    !Number.isInteger(parsed.lastIndex) ||
    !Number.isInteger(nextIndex) ||
    nextIndex < (parsed.lastIndex ?? 0) + 1
  ) {
    throw new HistoryBackupError("malformed", "backup manifest is not valid");
  }
  if (parsed.manifestSeq !== input.manifestSeq) {
    throw new HistoryBackupError("malformed", "backup manifest sequence does not match");
  }
  if (
    skipped.some((index) => !Number.isInteger(index) || index < 1) ||
    reservations.some(
      (row) =>
        !Number.isInteger(row.index) ||
        row.index < 1 ||
        typeof row.owner !== "string" ||
        !Number.isFinite(row.expiresAt),
    )
  ) {
    throw new HistoryBackupError("malformed", "backup manifest is not valid");
  }
  return {
    manifestSeq: parsed.manifestSeq!,
    chunkCount: parsed.chunkCount!,
    lastIndex: parsed.lastIndex!,
    nextIndex,
    skipped,
    reservations,
  };
}

function chunkAad(account: string, chunkIndex: number, keyId = "", generation = 1): Uint8Array {
  return concat([
    new Uint8Array([HISTORY_BACKUP_VERSION]),
    textEncoder.encode(`|${account}|${keyId}|${generation}|`),
    u32be(chunkIndex),
    textEncoder.encode(`|${HISTORY_BACKUP_APP_TAG}`),
  ]);
}

function keyCheckAad(account: string, generation = 1, keyId = ""): Uint8Array {
  return textEncoder.encode(`${HISTORY_BACKUP_APP_TAG}/key-check|${account}|${generation}|${keyId}`);
}

function wrapAad(account: string, label: string, generation = 1, keyId = ""): Uint8Array {
  return textEncoder.encode(`${HISTORY_BACKUP_APP_TAG}/wrap|${label}|${account}|${generation}|${keyId}`);
}

/** version ‖ nonce[12] ‖ ciphertext. Unique nonce per call. */
async function seal(keyBytes: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const key = await importAesKey(keyBytes);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: bufferOf(nonce), additionalData: bufferOf(aad) },
      key,
      bufferOf(plaintext),
    ),
  );
  return concat([new Uint8Array([HISTORY_BACKUP_VERSION]), nonce, cipher]);
}

async function open(keyBytes: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (sealed.byteLength < 1 + 12 + 16 || sealed[0] !== HISTORY_BACKUP_VERSION) {
    throw new HistoryBackupError("malformed", "backup blob has a bad version or length");
  }
  const key = await importAesKey(keyBytes);
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bufferOf(sealed.subarray(1, 13)),
        additionalData: bufferOf(aad),
      },
      key,
      bufferOf(sealed.subarray(13)),
    );
    return new Uint8Array(plain);
  } catch {
    throw new HistoryBackupError("wrong-key", "backup key check failed");
  }
}

export async function createHistoryBackupKeyCheck(
  backupKey: Uint8Array,
  account: string,
  generation = 1,
  keyId = "",
): Promise<Uint8Array> {
  return seal(
    backupKey,
    textEncoder.encode(HISTORY_BACKUP_KEY_CHECK_PLAINTEXT),
    keyCheckAad(account, generation, keyId),
  );
}

export async function verifyHistoryBackupKeyCheck(
  backupKey: Uint8Array,
  account: string,
  keyCheck: Uint8Array,
  generation = 1,
  keyId = "",
): Promise<void> {
  const plain = await open(backupKey, keyCheck, keyCheckAad(account, generation, keyId));
  if (textDecoder.decode(plain) !== HISTORY_BACKUP_KEY_CHECK_PLAINTEXT) {
    throw new HistoryBackupError("wrong-key", "backup key check failed");
  }
}

export async function wrapHistoryBackupDek(
  wrappingKey: Uint8Array,
  dek: Uint8Array,
  account: string,
  label: string,
  generation = 1,
  keyId = "",
): Promise<Uint8Array> {
  if (dek.byteLength !== 32) {
    throw new HistoryBackupError("malformed", "backup DEK must be 32 bytes");
  }
  return seal(wrappingKey, dek, wrapAad(account, label, generation, keyId));
}

export async function unwrapHistoryBackupDek(
  wrappingKey: Uint8Array,
  wrapped: Uint8Array,
  account: string,
  label: string,
  generation = 1,
  keyId = "",
): Promise<Uint8Array> {
  const dek = await open(wrappingKey, wrapped, wrapAad(account, label, generation, keyId));
  if (dek.byteLength !== 32) {
    throw new HistoryBackupError("malformed", "unwrapped backup DEK has the wrong length");
  }
  return dek;
}

export function padHistoryBackupPlaintext(plaintext: Uint8Array): Uint8Array {
  const needed = 4 + plaintext.byteLength;
  const size = Math.max(
    HISTORY_BACKUP_CHUNK_BUCKET,
    Math.ceil(needed / HISTORY_BACKUP_CHUNK_BUCKET) * HISTORY_BACKUP_CHUNK_BUCKET,
  );
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, plaintext.byteLength);
  out.set(plaintext, 4);
  return out;
}

export function unpadHistoryBackupPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.byteLength < 4) {
    throw new HistoryBackupError("malformed", "padded backup plaintext is too short");
  }
  const length = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (length > padded.byteLength - 4) {
    throw new HistoryBackupError("malformed", "padded backup plaintext length is invalid");
  }
  return padded.subarray(4, 4 + length);
}

function readChunkIndex(sealed: Uint8Array): number {
  if (sealed.byteLength < 1 + 4 + 12 + 16 || sealed[0] !== HISTORY_BACKUP_VERSION) {
    throw new HistoryBackupError("malformed", "backup blob has a bad version or length");
  }
  return new DataView(sealed.buffer, sealed.byteOffset + 1, 4).getUint32(0);
}

export function historyBackupChunkIndex(ciphertext: Uint8Array): number {
  return readChunkIndex(ciphertext);
}

export async function encryptHistoryBackupChunk(input: {
  backupKey: Uint8Array;
  account: string;
  conversationId: string;
  chunkIndex: number;
  keyId?: string;
  generation?: number;
  plaintext: HistoryBackupChunkPlaintext;
}): Promise<Uint8Array> {
  if (input.plaintext.conversationId !== input.conversationId) {
    throw new HistoryBackupError("malformed", "chunk conversation id mismatch");
  }
  if (!Number.isInteger(input.chunkIndex) || input.chunkIndex < 0 || input.chunkIndex > 0xffffffff) {
    throw new HistoryBackupError("malformed", "chunk index is out of range");
  }
  const json = textEncoder.encode(JSON.stringify(input.plaintext));
  const padded = padHistoryBackupPlaintext(json);
  const sealed = await seal(
    input.backupKey,
    padded,
    chunkAad(input.account, input.chunkIndex, input.keyId ?? "", input.generation ?? 1),
  );
  return concat([sealed.subarray(0, 1), u32be(input.chunkIndex), sealed.subarray(1)]);
}

export async function decryptHistoryBackupChunk(input: {
  backupKey: Uint8Array;
  account: string;
  conversationId: string;
  chunkIndex?: number;
  keyId?: string;
  generation?: number;
  ciphertext: Uint8Array;
}): Promise<HistoryBackupChunkPlaintext> {
  const storedIndex = readChunkIndex(input.ciphertext);
  if (input.chunkIndex !== undefined && input.chunkIndex !== storedIndex) {
    throw new HistoryBackupError("tampered", "backup chunk failed authentication");
  }
  const sealed = concat([input.ciphertext.subarray(0, 1), input.ciphertext.subarray(5)]);
  let padded: Uint8Array;
  try {
    padded = await open(
      input.backupKey,
      sealed,
      chunkAad(input.account, storedIndex, input.keyId ?? "", input.generation ?? 1),
    );
  } catch (cause) {
    if (cause instanceof HistoryBackupError) {
      throw new HistoryBackupError("tampered", "backup chunk failed authentication");
    }
    throw cause;
  }
  const json = unpadHistoryBackupPlaintext(padded);
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(json));
  } catch {
    throw new HistoryBackupError("malformed", "backup chunk plaintext is not JSON");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new HistoryBackupError("malformed", "backup chunk plaintext is not an object");
  }
  const record = parsed as HistoryBackupChunkPlaintext;
  if (record.v !== 1 || typeof record.conversationId !== "string" || !Array.isArray(record.messages)) {
    throw new HistoryBackupError("malformed", "backup chunk plaintext has the wrong shape");
  }
  if (input.conversationId && record.conversationId !== input.conversationId && input.conversationId !== "*") {
    throw new HistoryBackupError("malformed", "backup chunk conversation id mismatch");
  }
  return record;
}

function messageDedupeKey(message: HistoryBackupMessage): string | null {
  if (typeof message.id === "string" && message.id.length > 0) return `id:${message.id}`;
  if (typeof message.topicId === "string" && typeof message.seq === "number") {
    return `seq:${message.topicId}:${message.seq}`;
  }
  return null;
}

/** Merge restored messages into local history. Idempotent. Live MLS rows win ties on id. */
export function mergeHistoryBackupMessages(
  local: HistoryBackupMessage[],
  restored: HistoryBackupMessage[],
): HistoryBackupMessage[] {
  const next = [...local];
  const indexByKey = new Map<string, number>();
  for (let i = 0; i < next.length; i++) {
    const key = messageDedupeKey(next[i]!);
    if (key) indexByKey.set(key, i);
    const topicSeq =
      typeof next[i]!.topicId === "string" && typeof next[i]!.seq === "number"
        ? `seq:${next[i]!.topicId}:${next[i]!.seq}`
        : null;
    if (topicSeq) indexByKey.set(topicSeq, i);
  }
  for (const message of restored) {
    const keys = [
      typeof message.id === "string" && message.id.length > 0 ? `id:${message.id}` : null,
      typeof message.topicId === "string" && typeof message.seq === "number"
        ? `seq:${message.topicId}:${message.seq}`
        : null,
    ].filter((key): key is string => Boolean(key));
    const existingIndex = keys.map((key) => indexByKey.get(key)).find((idx) => idx !== undefined);
    if (existingIndex !== undefined) {
      const existing = next[existingIndex]!;
      next[existingIndex] = {
        ...message,
        ...existing,
        id: existing.id ?? message.id,
        topicId: existing.topicId ?? message.topicId,
        seq: existing.seq ?? message.seq,
      };
      continue;
    }
    const at = next.length;
    next.push(message);
    for (const key of keys) indexByKey.set(key, at);
  }
  return next;
}

export interface HistoryBackupRestoreCursor {
  conversationId: string | null;
  chunkIndex: number;
}

/** Apply one restored chunk and advance the cursor. Safe to retry. */
export function applyHistoryBackupRestoreChunk(input: {
  localByConversation: Record<string, HistoryBackupMessage[]>;
  conversationId: string;
  chunkIndex: number;
  messages: HistoryBackupMessage[];
  cursor: HistoryBackupRestoreCursor;
}): {
  localByConversation: Record<string, HistoryBackupMessage[]>;
  cursor: HistoryBackupRestoreCursor;
} {
  if (
    input.cursor.conversationId === input.conversationId &&
    input.chunkIndex < input.cursor.chunkIndex
  ) {
    return { localByConversation: input.localByConversation, cursor: input.cursor };
  }
  const current = input.localByConversation[input.conversationId] ?? [];
  const merged = mergeHistoryBackupMessages(current, input.messages);
  return {
    localByConversation: { ...input.localByConversation, [input.conversationId]: merged },
    cursor: { conversationId: input.conversationId, chunkIndex: input.chunkIndex + 1 },
  };
}
