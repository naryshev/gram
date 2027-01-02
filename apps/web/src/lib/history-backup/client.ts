import {
  assertHistoryBackupUnlockText,
  buildHistoryBackupUnlockText,
  buildHistoryBackupWrapKeyText,
  createHistoryBackupKeyCheck,
  decryptHistoryBackupChunk,
  historyBackupChunkNonce,
  deriveHistoryBackupKek,
  deriveHistoryBackupRecoveryKek,
  encryptHistoryBackupChunk,
  encryptHistoryBackupManifest,
  decryptHistoryBackupManifest,
  generateHistoryBackupDek,
  generateHistoryBackupKeyId,
  generateHistoryBackupRecoveryCode,
  mergeHistoryBackupMessages,
  signaturesMatch,
  unwrapHistoryBackupDek,
  verifyHistoryBackupKeyCheck,
  wrapHistoryBackupDek,
  type HistoryBackupMessage,
} from "@gram/crypto";
import type { ApiClient } from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { ed25519 } from "@noble/curves/ed25519.js";
import { isSmallOrderEd25519Key } from "../curve-fallback.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { memoryKeyStore } from "@gram/crypto";
import { indexedDbKeyStore, type DeviceKeyStore } from "../keystore-idb.js";
import type { ChatBubble } from "../chat-service.js";
import type { VerifiedBinding } from "../directory.js";
import {
  HistoryBackupSignError,
  signHistoryBackupMessage,
} from "../../adapters/wallet-connect.js";
import { backupUnlockText } from "./signer.js";

type BackupGesture = { readonly createdAt: number };

const ENABLED_KEY = "gram-history-backup-enabled";
const BUBBLE_KEY = "gram-bubbles";
const SELF_BUBBLE_KEY = "gram-self-bubbles";
const LEGACY_WRAP_SECRET_KEY = "gram-history-backup-wrap-secret";
const WRAP_VERSION = 1;
const UPLOADED_KEY = "gram-history-backup-uploaded";
const MANIFEST_FLOOR_KEY = "gram-history-backup-manifest-floor";

export class HistoryBackupClientError extends Error {
  readonly code: "needs-tap" | "needs-confirm" | "needs-recovery" | "needs-device" | "wrong-key" | "backup-exists";
  constructor(code: HistoryBackupClientError["code"], message: string) {
    super(message);
    this.name = "HistoryBackupClientError";
    this.code = code;
  }
}

export interface DeviceWrapSigner {
  deviceId: string;
  deviceSigningKeyHex: string;
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

type PendingConfirm = {
  accountId: string;
  firstSignature: Uint8Array;
  key: Uint8Array;
  keyId: Uint8Array;
  generation: number;
  deviceId: string;
};

let pendingConfirm: PendingConfirm | null = null;

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function readHistoryBackupEnabled(accountId: string): boolean {
  const stored = localStorage.getItem(`${ENABLED_KEY}:${accountId}`);
  return stored === null ? true : stored !== "0";
}

const memoryStores = new Map<string, DeviceKeyStore>();
let testStoreNamespace = "";

export function setHistoryBackupStoreNamespaceForTests(namespace: string): void {
  testStoreNamespace = namespace;
}

function storeId(accountId: string): string {
  return testStoreNamespace ? `${accountId}:${testStoreNamespace}` : accountId;
}

function keyStore(accountId: string) {
  const id = storeId(accountId);
  if (typeof indexedDB === "undefined") {
    const existing = memoryStores.get(id);
    if (existing) return existing;
    const created = memoryKeyStore();
    memoryStores.set(id, created);
    return created;
  }
  return indexedDbKeyStore(`${id}:history-backup`);
}

async function wrappingKey(accountId: string, slot: string): Promise<CryptoKey> {
  const store = keyStore(accountId);
  const existing = await store.getKey(slot);
  if (existing) return existing;
  const created = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const won = await store.putKey(slot, created);
  if (won) return created;
  const winner = await store.getKey(slot);
  if (!winner) throw new HistoryBackupClientError("wrong-key", "backup wrapping key is missing");
  return winner;
}

async function wrapBytes(accountId: string, slot: string, raw: Uint8Array): Promise<void> {
  const wrap = await wrappingKey(accountId, slot);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bufferOf(nonce) }, wrap, bufferOf(raw)));
  const packed = new Uint8Array(12 + cipher.byteLength);
  packed.set(nonce, 0);
  packed.set(cipher, 12);
  await keyStore(accountId).put(`wrapped-${slot}`, packed);
}

async function unwrapBytes(accountId: string, slot: string): Promise<Uint8Array | null> {
  const wrap = await keyStore(accountId).getKey(slot);
  const packed = await keyStore(accountId).get(`wrapped-${slot}`);
  if (!wrap || !packed || packed.byteLength < 13) return null;
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bufferOf(packed.subarray(0, 12)) },
      wrap,
      bufferOf(packed.subarray(12)),
    ),
  );
}

async function cacheKey(accountId: string, raw: Uint8Array, keyId: Uint8Array): Promise<void> {
  await wrapBytes(accountId, "backup-wrap", raw);
  await keyStore(accountId).put("key-id", new Uint8Array(keyId));
  const imported = await crypto.subtle.importKey("raw", bufferOf(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  await keyStore(accountId).putKey("backup-k", imported);
}

async function loadCachedKey(accountId: string): Promise<Uint8Array | null> {
  return unwrapBytes(accountId, "backup-wrap");
}

async function loadKeyId(accountId: string): Promise<Uint8Array | null> {
  const stored = await keyStore(accountId).get("key-id");
  return stored && stored.byteLength === 16 ? stored : null;
}

async function hasCachedKey(accountId: string): Promise<boolean> {
  const key = await loadCachedKey(accountId);
  if (!key) return false;
  key.fill(0);
  return true;
}

async function wrapSecret(accountId: string): Promise<Uint8Array> {
  localStorage.removeItem(`${LEGACY_WRAP_SECRET_KEY}:${accountId}`);
  const existing = await unwrapBytes(accountId, "wrap-secret");
  if (existing && existing.byteLength === 32) return existing;
  const secret = x25519.utils.randomSecretKey();
  await wrapBytes(accountId, "wrap-secret", secret);
  return secret;
}

function deviceWrapAad(account: string, recipientDeviceId: string, keyId: Uint8Array): Uint8Array {
  return new TextEncoder().encode(
    `gram/history-backup/v1/device-wrap|${WRAP_VERSION}|${account}|${recipientDeviceId}|${hexOf(keyId)}`,
  );
}

async function sealToDevice(input: {
  recipientPk: Uint8Array;
  key: Uint8Array;
  account: string;
  recipientDeviceId: string;
  keyId: Uint8Array;
  generation?: number;
}): Promise<Uint8Array> {
  const eph = x25519.utils.randomSecretKey();
  const ephPk = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, input.recipientPk);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const info = deviceWrapAad(input.account, input.recipientDeviceId, input.keyId);
  const wrapKey = hkdf(sha256, shared, salt, info, 32);
  const cryptoKey = await crypto.subtle.importKey("raw", bufferOf(wrapKey), { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const payload = new Uint8Array(4 + 16 + input.key.byteLength);
  new DataView(payload.buffer).setUint32(0, input.generation ?? 1);
  payload.set(input.keyId, 4);
  payload.set(input.key, 20);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: bufferOf(nonce), additionalData: bufferOf(info) },
      cryptoKey,
      bufferOf(payload),
    ),
  );
  payload.fill(0);
  const out = new Uint8Array(1 + 16 + 32 + 12 + cipher.byteLength);
  out[0] = WRAP_VERSION;
  out.set(salt, 1);
  out.set(ephPk, 17);
  out.set(nonce, 49);
  out.set(cipher, 61);
  eph.fill(0);
  shared.fill(0);
  wrapKey.fill(0);
  return out;
}

async function openFromDevice(input: {
  secret: Uint8Array;
  wrapped: Uint8Array;
  account: string;
  recipientDeviceId: string;
  keyId: Uint8Array;
}): Promise<{ key: Uint8Array; generation: number; keyId: Uint8Array }> {
  if (input.wrapped[0] !== WRAP_VERSION || input.wrapped.byteLength < 61 + 16) {
    throw new HistoryBackupClientError("wrong-key", "device wrap has a bad version");
  }
  const salt = input.wrapped.subarray(1, 17);
  const ephPk = input.wrapped.subarray(17, 49);
  const nonce = input.wrapped.subarray(49, 61);
  const cipher = input.wrapped.subarray(61);
  const shared = x25519.getSharedSecret(input.secret, ephPk);
  const info = deviceWrapAad(input.account, input.recipientDeviceId, input.keyId);
  const wrapKey = hkdf(sha256, shared, salt, info, 32);
  const cryptoKey = await crypto.subtle.importKey("raw", bufferOf(wrapKey), { name: "AES-GCM" }, false, ["decrypt"]);
  const opened = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bufferOf(nonce), additionalData: bufferOf(info) },
      cryptoKey,
      bufferOf(cipher),
    ),
  );
  shared.fill(0);
  wrapKey.fill(0);
  if (opened.byteLength === 32) {
    return { key: opened, generation: 1, keyId: input.keyId };
  }
  if (opened.byteLength !== 52) {
    throw new HistoryBackupClientError("wrong-key", "device wrap payload is the wrong length");
  }
  return {
    key: opened.subarray(20),
    generation: new DataView(opened.buffer, opened.byteOffset, 4).getUint32(0),
    keyId: opened.subarray(4, 20),
  };
}

export function requireVerifiedBinding(
  bindings: VerifiedBinding[],
  accountId: string,
  deviceId: string,
): VerifiedBinding {
  const match = bindings.find((binding) => binding.account === accountId && binding.deviceId === deviceId);
  if (!match) {
    throw new HistoryBackupClientError("needs-device", "device transfer requires a verified key binding");
  }
  return match;
}

export function verifyWrapKeyBinding(input: {
  binding: VerifiedBinding;
  accountId: string;
  wrapPk: string;
  wrapSig: string;
  keyId: string;
}): void {
  const publicKey = hexToBytes(input.binding.deviceSigningKeyHex);
  const signature = decodeBase64Url(input.wrapSig);
  if (!publicKey || !signature) {
    throw new HistoryBackupClientError("needs-device", "wrap key signature is missing");
  }
  const text = buildHistoryBackupWrapKeyText({
    account: input.accountId,
    deviceId: input.binding.deviceId,
    wrapPk: input.wrapPk,
    keyId: input.keyId,
  });
  if (isSmallOrderEd25519Key(publicKey)) {
    throw new HistoryBackupClientError("needs-device", "wrap key is not signed by the verified device key");
  }
  let ok = false;
  try {
    ok = ed25519.verify(signature, new TextEncoder().encode(text), publicKey, { zip215: false });
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new HistoryBackupClientError("needs-device", "wrap key is not signed by the verified device key");
  }
}

async function putWrapper(
  api: ApiClient,
  slot: string,
  bytes: Uint8Array,
  options?: { ifMatch?: string; ifNoneMatch?: string; appendChunkIds?: string[] },
): Promise<{ revision: number }> {
  return api.historyBackupPutWrapper(
    slot,
    {
      ciphertext: encodeBase64Url(bytes),
      sha256: encodeBase64Url(sha256(bytes)),
      ...(options?.appendChunkIds ? { appendChunkIds: options.appendChunkIds } : {}),
    },
    options,
  );
}

function isChunkNotLive(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : "";
  return /chunk is not live/.test(message);
}

async function listWrapperBytes(api: ApiClient): Promise<Uint8Array[]> {
  const listed = await api.historyBackupListWrappers();
  const out: Uint8Array[] = [];
  for (const wrapper of listed.wrappers) {
    const got = await api.historyBackupGetWrapper(wrapper.wrapperId);
    const bytes = decodeBase64Url(got.ciphertext);
    if (bytes) out.push(bytes);
  }
  return out;
}

function encodeWrapper(kind: number, keyId: Uint8Array, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + 16 + body.byteLength);
  out[0] = kind;
  out.set(keyId, 1);
  out.set(body, 17);
  return out;
}

async function publishWrapKey(
  api: ApiClient,
  accountId: string,
  device: DeviceWrapSigner,
  keyId: Uint8Array,
): Promise<void> {
  const secret = await wrapSecret(accountId);
  const wrapPk = encodeBase64Url(x25519.getPublicKey(secret));
  secret.fill(0);
  const keyIdHex = hexOf(keyId);
  const text = buildHistoryBackupWrapKeyText({
    account: accountId,
    deviceId: device.deviceId,
    wrapPk,
    keyId: keyIdHex,
  });
  const wrapSig = encodeBase64Url(await device.sign(new TextEncoder().encode(text)));
  await api.historyBackupPutWrapKey({ wrapPk, wrapSig, keyId: keyIdHex });
}

async function keyIdFromServer(api: ApiClient): Promise<Uint8Array | null> {
  for (const blob of await listWrapperBytes(api)) {
    if (blob.byteLength >= 17) return blob.subarray(1, 17);
  }
  const listed = await api.historyBackupListChunks();
  const hex = listed.chunks[0]?.keyId;
  return hex ? hexToBytes(hex) : null;
}

async function resolveKeyId(api: ApiClient, accountId: string): Promise<Uint8Array> {
  return (await loadKeyId(accountId)) ?? (await keyIdFromServer(api)) ?? generateHistoryBackupKeyId();
}

async function tryDeviceHandoff(
  api: ApiClient,
  accountId: string,
  device: DeviceWrapSigner,
): Promise<{ key: Uint8Array; keyId: Uint8Array; generation: number } | null> {
  const keyId = await resolveKeyId(api, accountId);
  await publishWrapKey(api, accountId, device, keyId);
  const secret = await wrapSecret(accountId);
  try {
    for (const blob of await listWrapperBytes(api)) {
      if (blob[0] !== 2) continue;
      try {
        const opened = await openFromDevice({
          secret,
          wrapped: blob.subarray(17),
          account: accountId,
          recipientDeviceId: device.deviceId,
          keyId: blob.subarray(1, 17),
        });
        const floor = lastSeenGeneration(accountId);
        if (floor !== null && opened.generation < floor) {
          throw new HistoryBackupClientError("wrong-key", "backup generation rolled back");
        }
        return { key: opened.key, keyId: opened.keyId, generation: opened.generation };
      } catch {
        // Try the next wrapper.
      }
    }
    return null;
  } finally {
    secret.fill(0);
  }
}

function floorKey(base: string, accountId: string): string {
  return testStoreNamespace ? `${base}:${accountId}:${testStoreNamespace}` : `${base}:${accountId}`;
}

type BackupFloor = {
  generation: number;
  manifestSeq: number;
  listLen: number;
  chunkIds: string[];
};

function lastSeenGeneration(accountId: string): number | null {
  return readBackupFloor(accountId)?.generation ?? null;
}

function readBackupFloor(accountId: string): BackupFloor | null {
  const raw = localStorage.getItem(floorKey(MANIFEST_FLOOR_KEY, accountId));
  if (!raw) {
    const legacy = localStorage.getItem(floorKey("gram-history-backup-generation", accountId));
    const generation = Number(legacy);
    if (Number.isInteger(generation) && generation >= 1) {
      return { generation, manifestSeq: 0, listLen: 0, chunkIds: [] };
    }
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as BackupFloor;
    if (
      Number.isInteger(parsed.generation) &&
      Number.isInteger(parsed.manifestSeq) &&
      Number.isInteger(parsed.listLen) &&
      Array.isArray(parsed.chunkIds)
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export function readHistoryBackupFloorForTests(accountId: string): BackupFloor | null {
  return readBackupFloor(accountId);
}

function floorAllows(
  floor: BackupFloor | null,
  generation: number,
  manifestSeq: number,
  chunks: HistoryBackupManifestChunk[],
): void {
  if (!floor) return;
  if (generation < floor.generation) {
    throw new HistoryBackupClientError("wrong-key", "backup generation rolled back");
  }
  if (generation > floor.generation) return;
  if (manifestSeq < floor.manifestSeq || chunks.length < floor.listLen) {
    throw new HistoryBackupClientError("wrong-key", "backup manifest rolled back");
  }
  const remoteIds = chunks.map((chunk) => chunk.chunkId);
  const prefix = floor.chunkIds.every((id, index) => remoteIds[index] === id);
  const contained = floor.chunkIds.every((id) => remoteIds.includes(id));
  if (!prefix && !contained) {
    throw new HistoryBackupClientError("wrong-key", "backup manifest rolled back");
  }
}

function commitBackupFloor(accountId: string, floor: BackupFloor): void {
  const last = readBackupFloor(accountId);
  floorAllows(last, floor.generation, floor.manifestSeq, floor.chunkIds.map((chunkId) => ({
    chunkId,
    chunkNonce: chunkId,
    ctLen: 1,
  })));
  if (last && floor.generation === last.generation) {
    if (floor.manifestSeq < last.manifestSeq || floor.listLen < last.listLen) {
      throw new HistoryBackupClientError("wrong-key", "backup manifest rolled back");
    }
  }
  localStorage.setItem(floorKey(MANIFEST_FLOOR_KEY, accountId), JSON.stringify(floor));
}

function isPreconditionFailed(cause: unknown): boolean {
  return Boolean(cause && typeof cause === "object" && "status" in cause && (cause as { status: number }).status === 412);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

type HistoryBackupManifestChunk = { chunkId: string; chunkNonce: string; ctLen: number };

type RemoteManifest = {
  revision: number | null;
  manifestSeq: number;
  chunks: HistoryBackupManifestChunk[];
};

const HISTORY_BACKUP_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
let orphanGraceMs = HISTORY_BACKUP_ORPHAN_GRACE_MS;
let backupNow = () => Date.now();
let beforeManifestAppend: (() => Promise<void>) | null = null;

export function setHistoryBackupClockForTests(now: () => number): void {
  backupNow = now;
}

export function setHistoryBackupOrphanGraceForTests(graceMs: number): void {
  orphanGraceMs = graceMs;
}

export function setHistoryBackupBeforeAppendForTests(hook: (() => Promise<void>) | null): void {
  beforeManifestAppend = hook;
}

function assertUniqueManifestChunks(chunks: HistoryBackupManifestChunk[]): void {
  const ids = new Set<string>();
  const nonces = new Set<string>();
  for (const chunk of chunks) {
    if (ids.has(chunk.chunkId) || nonces.has(chunk.chunkNonce)) {
      throw new HistoryBackupClientError("wrong-key", "backup manifest lists a duplicate chunk");
    }
    ids.add(chunk.chunkId);
    nonces.add(chunk.chunkNonce);
  }
}

function mergeManifestChunks(
  remote: HistoryBackupManifestChunk[],
  local: HistoryBackupManifestChunk[],
): HistoryBackupManifestChunk[] {
  const seenIds = new Set(remote.map((chunk) => chunk.chunkId));
  const seenNonces = new Set(remote.map((chunk) => chunk.chunkNonce));
  const merged = [...remote];
  for (const chunk of local) {
    if (seenIds.has(chunk.chunkId)) continue;
    if (seenNonces.has(chunk.chunkNonce)) {
      throw new HistoryBackupClientError("wrong-key", "backup manifest lists a duplicate chunk");
    }
    merged.push(chunk);
    seenIds.add(chunk.chunkId);
    seenNonces.add(chunk.chunkNonce);
  }
  assertUniqueManifestChunks(merged);
  return merged;
}

async function readRemoteManifest(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  generation: number,
): Promise<RemoteManifest> {
  const listed = await api.historyBackupListWrappers();
  const slot = listed.wrappers.find((wrapper) => wrapper.slot === `manifest:${generation}`);
  if (!slot) {
    return { revision: null, manifestSeq: 0, chunks: [] };
  }
  const got = await api.historyBackupGetWrapper(slot.wrapperId);
  const bytes = decodeBase64Url(got.ciphertext);
  if (!bytes || bytes[0] !== 4 || bytes.byteLength < 21) {
    throw new HistoryBackupClientError("wrong-key", "backup manifest is missing");
  }
  const manifestSeq = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(17);
  const opened = await decryptHistoryBackupManifest({
    backupKey: key,
    account: accountId,
    keyId: hexOf(bytes.subarray(1, 17)),
    generation,
    manifestSeq,
    ciphertext: bytes.subarray(21),
  });
  assertUniqueManifestChunks(opened.chunks);
  floorAllows(readBackupFloor(accountId), generation, opened.manifestSeq, opened.chunks);
  return {
    revision: slot.revision,
    manifestSeq: opened.manifestSeq,
    chunks: opened.chunks,
  };
}

async function writeManifestCas(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  keyId: string,
  generation: number,
  local: HistoryBackupManifestChunk[],
): Promise<RemoteManifest> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const remote = await readRemoteManifest(api, accountId, key, generation);
    const chunks = mergeManifestChunks(remote.chunks, local);
    if (chunks.length < remote.chunks.length) {
      throw new HistoryBackupClientError("wrong-key", "backup manifest rolled back");
    }
    const floor = readBackupFloor(accountId);
    const manifestSeq = Math.max(remote.manifestSeq, floor?.generation === generation ? floor.manifestSeq : 0) + 1;
    const manifest = await encryptHistoryBackupManifest({
      backupKey: key,
      account: accountId,
      keyId,
      generation,
      manifestSeq,
      chunks,
    });
    try {
      const stored = await putWrapper(
        api,
        `manifest:${generation}`,
        encodeManifestWrapper(hexToBytes(keyId) ?? new Uint8Array(16), manifestSeq, manifest),
        {
          ...(remote.revision === null ? { ifNoneMatch: "*" } : { ifMatch: `"${remote.revision}"` }),
          appendChunkIds: local.map((chunk) => chunk.chunkId),
        },
      );
      await gcHistoryBackupOrphans(api, accountId, key, generation, { force: true });
      return { revision: stored.revision, manifestSeq, chunks };
    } catch (cause) {
      if (isChunkNotLive(cause)) throw cause;
      if (!isPreconditionFailed(cause) || attempt === 4) throw cause;
      await sleep(30 * 2 ** attempt + Math.floor(Math.random() * 30));
    }
  }
  throw new HistoryBackupClientError("wrong-key", "backup manifest changed during upload");
}

const HISTORY_BACKUP_GC_INTERVAL_MS = 60 * 60 * 1000;
let gcIntervalMs = HISTORY_BACKUP_GC_INTERVAL_MS;

export function setHistoryBackupGcIntervalForTests(intervalMs: number): void {
  gcIntervalMs = intervalMs;
}

async function gcHistoryBackupOrphans(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  generation: number,
  options?: { force?: boolean },
): Promise<void> {
  if (!api.historyBackupDeleteChunk) return;
  const stampKey = `gram-history-backup-gc:${accountId}`;
  const last = Number(localStorage.getItem(stampKey) ?? "0");
  if (!options?.force && Number.isFinite(last) && backupNow() - last < gcIntervalMs) return;
  try {
    const latest = await readRemoteManifest(api, accountId, key, generation);
    const referenced = new Set(latest.chunks.map((chunk) => chunk.chunkId));
    const listed = await api.historyBackupListChunks();
    for (const chunk of listed.chunks) {
      if (referenced.has(chunk.chunkId)) continue;
      const created = Date.parse(chunk.createdAt);
      if (!Number.isFinite(created) || backupNow() - created < orphanGraceMs) continue;
      try {
        await api.historyBackupDeleteChunk(chunk.chunkId);
      } catch (cause) {
        console.error("history backup orphan delete failed", chunk.chunkId, cause);
      }
    }
    localStorage.setItem(stampKey, String(backupNow()));
  } catch (cause) {
    console.error("history backup orphan GC failed", cause);
  }
}

function encodeManifestWrapper(keyId: Uint8Array, manifestSeq: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + 16 + 4 + body.byteLength);
  out[0] = 4;
  out.set(keyId, 1);
  new DataView(out.buffer).setUint32(17, manifestSeq);
  out.set(body, 21);
  return out;
}

async function currentGeneration(api: ApiClient, accountId: string): Promise<number> {
  const meta = await api.historyBackupGet();
  const generation = meta.generation ?? 1;
  const last = lastSeenGeneration(accountId);
  if (last !== null && generation < last) {
    throw new HistoryBackupClientError("wrong-key", "backup generation rolled back");
  }
  if (last !== null && generation > last) {
    localStorage.removeItem(`${UPLOADED_KEY}:${accountId}`);
  }
  return generation;
}

async function signBackupMessage(
  accountId: string,
  gesture: BackupGesture,
  generation: number,
  keyId: string,
): Promise<Uint8Array> {
  const text = backupUnlockText(accountId, generation, keyId);
  try {
    return await signHistoryBackupMessage(accountId, gesture, text);
  } catch (cause) {
    if (cause instanceof HistoryBackupSignError) throw cause;
    throw cause;
  }
}

function kekFromSignature(signature: Uint8Array, accountId: string, generation: number, keyId: string): Uint8Array {
  const message = buildHistoryBackupUnlockText({ account: accountId, network: "mainnet", generation, keyId });
  assertHistoryBackupUnlockText(message, { account: accountId, network: "mainnet", generation, keyId });
  return deriveHistoryBackupKek({
    signature,
    account: accountId,
    network: "mainnet",
    message,
  });
}

async function backupExists(api: ApiClient): Promise<boolean> {
  const meta = await api.historyBackupGet();
  if (meta.chunkCount > 0 || meta.lastBackupAt) return true;
  const wrappers = await api.historyBackupListWrappers();
  return wrappers.wrappers.length > 0;
}

async function recoverExistingKey(input: {
  api: ApiClient;
  accountId: string;
  device: DeviceWrapSigner;
  gesture?: BackupGesture;
}): Promise<{ key: Uint8Array; keyId: Uint8Array } | null> {
  const cached = await loadCachedKey(input.accountId);
  const cachedId = await loadKeyId(input.accountId);
  if (cached && cachedId) return { key: cached, keyId: cachedId };
  const handed = await tryDeviceHandoff(input.api, input.accountId, input.device);
  if (handed) return handed;
  if (!input.gesture) return null;
  const generation = await currentGeneration(input.api, input.accountId);
  const blobs = await listWrapperBytes(input.api);
  const keyIdBytes = [...blobs].reverse().find((blob) => blob.byteLength >= 17)?.subarray(1, 17);
  if (!keyIdBytes) return null;
  const keyIdHex = hexOf(keyIdBytes);
  const signature = await signBackupMessage(input.accountId, input.gesture, generation, keyIdHex);
  const kek = kekFromSignature(signature, input.accountId, generation, keyIdHex);
  for (const blob of blobs) {
    if (blob[0] !== 1) continue;
    const body = blob.subarray(17);
    const wrappedLen = ((body[0] ?? 0) << 8) | (body[1] ?? 0);
    try {
      const opened = await unwrapHistoryBackupDek(
        kek,
        body.subarray(2, 2 + wrappedLen),
        input.accountId,
        "signature",
        generation,
        hexOf(blob.subarray(1, 17)),
      );
      await verifyHistoryBackupKeyCheck(
        opened,
        input.accountId,
        body.subarray(2 + wrappedLen),
        generation,
        hexOf(blob.subarray(1, 17)),
      );
      return { key: opened, keyId: blob.subarray(1, 17) };
    } catch {
      continue;
    }
  }
  return null;
}

async function writeRecoveryWrapper(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  keyId: Uint8Array,
  generation: number,
): Promise<string> {

  const code = generateHistoryBackupRecoveryCode();
  const salt = generateHistoryBackupRecoveryCode();
  const kek = deriveHistoryBackupRecoveryKek({ code, salt, account: accountId });
  const wrapped = await wrapHistoryBackupDek(kek, key, accountId, "recovery", generation, hexOf(keyId));
  const body = new Uint8Array(salt.byteLength + wrapped.byteLength);
  body.set(salt, 0);
  body.set(wrapped, salt.byteLength);
  await putWrapper(api, "recovery", encodeWrapper(3, keyId, body));
  return encodeBase64Url(code);
}

async function writeSignatureWrapper(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  keyId: Uint8Array,
  signature: Uint8Array,
  generation: number,
  deviceId: string,
): Promise<void> {
  const kek = kekFromSignature(signature, accountId, generation, hexOf(keyId));
  const wrapped = await wrapHistoryBackupDek(kek, key, accountId, "signature", generation, hexOf(keyId));
  const check = await createHistoryBackupKeyCheck(key, accountId, generation, hexOf(keyId));
  const body = new Uint8Array(2 + wrapped.byteLength + check.byteLength);
  body[0] = wrapped.byteLength >> 8;
  body[1] = wrapped.byteLength & 0xff;
  body.set(wrapped, 2);
  body.set(check, 2 + wrapped.byteLength);
  await putWrapper(api, `1:${deviceId}`, encodeWrapper(1, keyId, body));
}

export async function enableHistoryBackup(input: {
  api: ApiClient;
  gesture: BackupGesture;
  accountId: string;
  device: DeviceWrapSigner;
}): Promise<{ recoveryCode: string | null; needsConfirm: boolean; deterministic: boolean }> {
  localStorage.setItem(`${ENABLED_KEY}:${input.accountId}`, "1");
  clearPendingConfirm();
  const exists = await backupExists(input.api);
  const recovered = await recoverExistingKey({
    api: input.api,
    accountId: input.accountId,
    device: input.device,
  });
  let key = recovered?.key ?? null;
  let keyId = recovered?.keyId ?? (await loadKeyId(input.accountId)) ?? (exists ? await keyIdFromServer(input.api) : null);
  if (!key && exists) {
    throw new HistoryBackupClientError(
      "backup-exists",
      "A backup already exists. Restore it from another device, the wallet signature, or the recovery code.",
    );
  }
  const firstEnable = !exists;
  if (!key) {
    key = generateHistoryBackupDek();
    keyId = generateHistoryBackupKeyId();
  }
  if (!keyId) keyId = generateHistoryBackupKeyId();
  const generation = await currentGeneration(input.api, input.accountId);
  let firstSignature: Uint8Array | null = null;
  if (firstEnable) {
    firstSignature = await signBackupMessage(
      input.accountId,
      input.gesture,
      generation,
      hexOf(keyId),
    );
  }
  try {
    await cacheKey(input.accountId, key, keyId);
    await input.api.historyBackupPut({ enabled: true });
    await publishWrapKey(input.api, input.accountId, input.device, keyId);
    const secret = await wrapSecret(input.accountId);
  const selfWrap = await sealToDevice({
    recipientPk: x25519.getPublicKey(secret),
    key,
    account: input.accountId,
    recipientDeviceId: input.device.deviceId,
    keyId,
    generation,
  });
    secret.fill(0);
    await putWrapper(input.api, `2:${input.device.deviceId}`, encodeWrapper(2, keyId, selfWrap));
    await uploadLocalHistory(input.api, input.accountId, key, generation, input.device.deviceId);
    if (!firstEnable || !firstSignature) {
      key.fill(0);
      return { recoveryCode: null, needsConfirm: false, deterministic: true };
    }
    pendingConfirm = {
      accountId: input.accountId,
      firstSignature,
      key: new Uint8Array(key),
      keyId: new Uint8Array(keyId),
      generation,
      deviceId: input.device.deviceId,
    };
    key.fill(0);
    return { recoveryCode: null, needsConfirm: true, deterministic: false };
  } catch (cause) {
    firstSignature?.fill(0);
    key.fill(0);
    clearPendingConfirm();
    throw cause;
  }
}

export async function confirmHistoryBackupEnable(input: {
  api: ApiClient;
  gesture: BackupGesture;
  accountId: string;
}): Promise<{ recoveryCode: string | null; deterministic: boolean }> {
  const pending = pendingConfirm;
  if (!pending || pending.accountId !== input.accountId) {
    throw new HistoryBackupClientError("needs-confirm", "Tap again to confirm the backup signature.");
  }
  try {
    const second = await signBackupMessage(
      input.accountId,
      input.gesture,
      pending.generation,
      hexOf(pending.keyId),
    );
    const matched = signaturesMatch(pending.firstSignature, second);
    let recoveryCode: string | null = null;
    if (matched) {
      await writeSignatureWrapper(
        input.api,
        input.accountId,
        pending.key,
        pending.keyId,
        pending.firstSignature,
        pending.generation,
        pending.deviceId,
      );
    } else {
      recoveryCode = await writeRecoveryWrapper(
        input.api,
        input.accountId,
        pending.key,
        pending.keyId,
        pending.generation,
      );
    }
    return { recoveryCode, deterministic: matched };
  } finally {
    clearPendingConfirm();
  }
}

export async function cancelHistoryBackupConfirm(input: {
  api: ApiClient;
  accountId: string;
}): Promise<{ recoveryCode: string }> {
  const pending = pendingConfirm;
  if (!pending || pending.accountId !== input.accountId) {
    throw new HistoryBackupClientError("needs-confirm", "There is no backup confirmation to cancel.");
  }
  try {
    const recoveryCode = await writeRecoveryWrapper(
      input.api,
      input.accountId,
      pending.key,
      pending.keyId,
      pending.generation,
    );
    return { recoveryCode };
  } finally {
    clearPendingConfirm();
  }
}

function clearPendingConfirm(): void {
  if (pendingConfirm) {
    pendingConfirm.firstSignature.fill(0);
    pendingConfirm.key.fill(0);
  }
  pendingConfirm = null;
}

export function resetHistoryBackupConfirmForTests(): void {
  clearPendingConfirm();
}

export function abandonHistoryBackupConfirm(): void {
  clearPendingConfirm();
}

export async function handoffHistoryBackupKey(input: {
  api: ApiClient;
  accountId: string;
  recipientDeviceId: string;
  bindings: VerifiedBinding[];
}): Promise<void> {
  const binding = requireVerifiedBinding(input.bindings, input.accountId, input.recipientDeviceId);
  const key = await loadCachedKey(input.accountId);
  const keyId = await loadKeyId(input.accountId);
  if (!key || !keyId) throw new HistoryBackupClientError("needs-device", "this device does not hold the backup key");
  try {
    const keys = await input.api.historyBackupListWrapKeys();
    const recipient = keys.devices.find((device) => device.deviceId === input.recipientDeviceId);
    if (!recipient?.wrapPk || !recipient.wrapSig || !recipient.keyId) {
      throw new HistoryBackupClientError("needs-device", "the new device has not published a signed wrap key");
    }
    verifyWrapKeyBinding({
      binding,
      accountId: input.accountId,
      wrapPk: recipient.wrapPk,
      wrapSig: recipient.wrapSig,
      keyId: recipient.keyId,
    });
    const recipientPk = decodeBase64Url(recipient.wrapPk);
    if (!recipientPk) throw new HistoryBackupClientError("needs-device", "wrap key is not valid");
    const sealed = await sealToDevice({
      recipientPk,
      key,
      account: input.accountId,
      recipientDeviceId: input.recipientDeviceId,
      keyId,
      generation: lastSeenGeneration(input.accountId) ?? 1,
    });
    await putWrapper(input.api, `2:${input.recipientDeviceId}`, encodeWrapper(2, keyId, sealed));
  } finally {
    key.fill(0);
  }
}

/** Silent path used after sign-in. Never calls the wallet signer. */
export async function trySilentHistoryBackupRestore(input: {
  api: ApiClient;
  accountId: string;
  device: DeviceWrapSigner;
}): Promise<boolean> {
  if (await hasCachedKey(input.accountId)) return true;
  const handed = await tryDeviceHandoff(input.api, input.accountId, input.device);
  if (!handed) return false;
  await currentGeneration(input.api, input.accountId);
  await cacheKey(input.accountId, handed.key, handed.keyId);
  await downloadHistory(input.api, input.accountId, handed.key);
  handed.key.fill(0);
  return true;
}

export async function restoreHistoryBackupWithTap(input: {
  api: ApiClient;
  gesture: BackupGesture;
  accountId: string;
  device: DeviceWrapSigner;
  recoveryCode?: string;
}): Promise<Record<string, ChatBubble[]>> {
  const recovered = await recoverExistingKey({
    api: input.api,
    accountId: input.accountId,
    device: input.device,
    gesture: input.gesture,
  });
  let key = recovered?.key ?? null;
  let keyId = recovered?.keyId ?? null;
  if (!key && input.recoveryCode) {
    const code = decodeBase64Url(input.recoveryCode);
    if (!code) throw new HistoryBackupClientError("needs-recovery", "recovery code is not valid");
    const generation = await currentGeneration(input.api, input.accountId);
    for (const blob of await listWrapperBytes(input.api)) {
      if (blob[0] !== 3) continue;
      try {
        const body = blob.subarray(17);
        const kek = deriveHistoryBackupRecoveryKek({
          code,
          salt: body.subarray(0, 32),
          account: input.accountId,
        });
        key = await unwrapHistoryBackupDek(
          kek,
          body.subarray(32),
          input.accountId,
          "recovery",
          generation,
          hexOf(blob.subarray(1, 17)),
        );
        keyId = blob.subarray(1, 17);
        break;
      } catch {
        continue;
      }
    }
  }
  if (!key || !keyId) {
    throw new HistoryBackupClientError(
      "needs-tap",
      "Open Gram on another linked device, or enter the recovery code.",
    );
  }
  await cacheKey(input.accountId, key, keyId);
  const history = await downloadHistory(input.api, input.accountId, key);
  key.fill(0);
  return history;
}

function readLocalHistory(accountId: string): Record<string, ChatBubble[]> {
  const stored = readJson<Record<string, ChatBubble[]>>(`${BUBBLE_KEY}:${accountId}`, {});
  const self = readJson<ChatBubble[]>(`${SELF_BUBBLE_KEY}:${accountId}`, []);
  if (self.length > 0) stored[accountId] = self;
  return stored;
}

function conversationFingerprint(conversationId: string, bubbles: ChatBubble[]): string {
  return encodeBase64Url(
    sha256(
      new TextEncoder().encode(
        JSON.stringify({
          conversationId,
          bubbles: bubbles.map((bubble) => [bubble.id, bubble.from, bubble.text, bubble.topicId, bubble.sequence]),
        }),
      ),
    ),
  );
}

async function chunkStillPresent(api: ApiClient, chunkId: string): Promise<boolean> {
  try {
    await api.historyBackupGetChunk(chunkId);
    return true;
  } catch {
    return false;
  }
}

async function uploadLocalHistory(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
  generation: number,
  _deviceId: string,
): Promise<void> {
  const history = readLocalHistory(accountId);
  const uploaded = readJson<Record<string, string>>(`${UPLOADED_KEY}:${accountId}`, {});
  const keyId = hexOf((await loadKeyId(accountId)) ?? new Uint8Array(16));
  const remote = await readRemoteManifest(api, accountId, key, generation);
  if (remote.revision === null) {
    await writeManifestCas(api, accountId, key, keyId, generation, []);
  }
  let committed = await readRemoteManifest(api, accountId, key, generation);
  for (const [conversationId, bubbles] of Object.entries(history)) {
    const fingerprint = conversationFingerprint(conversationId, bubbles);
    if (uploaded[conversationId] === fingerprint) continue;
    const messages: HistoryBackupMessage[] = bubbles.map((bubble) => ({
      conversationId,
      id: bubble.id,
      from: bubble.from,
      sentAt: bubble.sentAt,
      consensusTimestamp: bubble.consensusTimestamp,
      topicId: bubble.topicId,
      seq: bubble.sequence,
      text: bubble.text,
    }));
    let appended = false;
    for (let attempt = 0; attempt < 3 && !appended; attempt++) {
      const ciphertext = await encryptHistoryBackupChunk({
        backupKey: key,
        account: accountId,
        conversationId,
        keyId,
        generation,
        plaintext: { v: 1, conversationId, messages },
      });
      const chunkId = encodeBase64Url(sha256(ciphertext));
      const chunkNonce = encodeBase64Url(historyBackupChunkNonce(ciphertext));
      try {
        await api.historyBackupPutChunk({
          ciphertext: encodeBase64Url(ciphertext),
          sha256: chunkId,
          keyId,
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "";
        if (/quota|413/.test(message)) {
          await gcHistoryBackupOrphans(api, accountId, key, generation, { force: true });
          await api.historyBackupPutChunk({
            ciphertext: encodeBase64Url(ciphertext),
            sha256: chunkId,
            keyId,
          });
        } else if (!/reservation expired|being deleted|409/.test(message)) {
          throw cause;
        } else {
          await api.historyBackupPutChunk({
            ciphertext: encodeBase64Url(ciphertext),
            sha256: chunkId,
            keyId,
          });
        }
      }
      if (beforeManifestAppend) await beforeManifestAppend();
      if (!(await chunkStillPresent(api, chunkId))) continue;
      try {
        committed = await writeManifestCas(api, accountId, key, keyId, generation, [
          { chunkId, chunkNonce, ctLen: ciphertext.byteLength },
        ]);
        appended = true;
      } catch (cause) {
        if (!isChunkNotLive(cause)) throw cause;
      }
    }
    if (!appended) {
      throw new HistoryBackupClientError("wrong-key", "backup chunk disappeared before it was appended");
    }
    uploaded[conversationId] = fingerprint;
    localStorage.setItem(`${UPLOADED_KEY}:${accountId}`, JSON.stringify(uploaded));
  }
  commitBackupFloor(accountId, {
    generation,
    manifestSeq: committed.manifestSeq,
    listLen: committed.chunks.length,
    chunkIds: committed.chunks.map((chunk) => chunk.chunkId),
  });
  await gcHistoryBackupOrphans(api, accountId, key, generation);
}

async function downloadHistory(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
): Promise<Record<string, ChatBubble[]>> {
  const generation = await currentGeneration(api, accountId);
  const keyId = hexOf((await loadKeyId(accountId)) ?? (await keyIdFromServer(api)) ?? new Uint8Array(16));
  const manifest = await readRemoteManifest(api, accountId, key, generation);
  if (manifest.revision === null) {
    throw new HistoryBackupClientError("wrong-key", "backup manifest is missing");
  }
  const history = readLocalHistory(accountId);
  const uploaded = readJson<Record<string, string>>(`${UPLOADED_KEY}:${accountId}`, {});
  for (const entry of manifest.chunks) {
    let got: { ciphertext: string };
    try {
      got = await api.historyBackupGetChunk(entry.chunkId);
    } catch {
      throw new HistoryBackupClientError("wrong-key", "backup manifest lists a missing chunk");
    }
    const bytes = decodeBase64Url(got.ciphertext);
    if (!bytes) {
      throw new HistoryBackupClientError("wrong-key", "backup chunk ciphertext did not decode");
    }
    if (encodeBase64Url(sha256(bytes)) !== entry.chunkId || bytes.byteLength !== entry.ctLen) {
      throw new HistoryBackupClientError("wrong-key", "backup chunk does not match the manifest");
    }
    const expectedNonce = decodeBase64Url(entry.chunkNonce);
    let opened: Awaited<ReturnType<typeof decryptHistoryBackupChunk>>;
    try {
      opened = await decryptHistoryBackupChunk({
        backupKey: key,
        account: accountId,
        conversationId: "*",
        keyId,
        generation,
        chunkNonce: expectedNonce ?? undefined,
        ciphertext: bytes,
      });
    } catch (cause) {
      throw new HistoryBackupClientError(
        "wrong-key",
        cause instanceof Error ? cause.message : "backup chunk failed to restore",
      );
    }
    const local = (history[opened.conversationId] ?? []).map((bubble) => ({
      conversationId: opened.conversationId,
      id: bubble.id,
      from: bubble.from,
      text: bubble.text,
      topicId: bubble.topicId,
      seq: bubble.sequence,
    }));
    const merged = mergeHistoryBackupMessages(local, opened.messages);
    history[opened.conversationId] = merged.map((message) => ({
      from: String(message.from),
      text: typeof message.text === "string" ? message.text : undefined,
      id: typeof message.id === "string" ? message.id : undefined,
      topicId: typeof message.topicId === "string" ? message.topicId : undefined,
      sequence: typeof message.seq === "number" ? message.seq : undefined,
    }));
    uploaded[opened.conversationId] = conversationFingerprint(
      opened.conversationId,
      history[opened.conversationId] ?? [],
    );
  }
  const self = history[accountId] ?? [];
  const rest = { ...history };
  delete rest[accountId];
  localStorage.setItem(`${BUBBLE_KEY}:${accountId}`, JSON.stringify(rest));
  localStorage.setItem(`${SELF_BUBBLE_KEY}:${accountId}`, JSON.stringify(self));
  localStorage.setItem(`${UPLOADED_KEY}:${accountId}`, JSON.stringify(uploaded));
  commitBackupFloor(accountId, {
    generation,
    manifestSeq: manifest.manifestSeq,
    listLen: manifest.chunks.length,
    chunkIds: manifest.chunks.map((chunk) => chunk.chunkId),
  });
  return history;
}

export async function setHistoryBackupEnabledFlag(accountId: string, enabled: boolean): Promise<void> {
  localStorage.setItem(`${ENABLED_KEY}:${accountId}`, enabled ? "1" : "0");
}
