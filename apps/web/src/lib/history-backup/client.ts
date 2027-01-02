import {
  buildHistoryBackupUnlockText,
  createHistoryBackupKeyCheck,
  decryptHistoryBackupChunk,
  deriveHistoryBackupKek,
  deriveHistoryBackupRecoveryKek,
  encryptHistoryBackupChunk,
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
import { sha256 } from "@noble/hashes/sha2.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { indexedDbKeyStore } from "../keystore-idb.js";
import type { ChatBubble } from "../chat-service.js";
import type { VerifiedBinding } from "../directory.js";
import type { BackupSigner } from "./signer.js";

const ENABLED_KEY = "gram-history-backup-enabled";
const BUBBLE_KEY = "gram-bubbles";
const SELF_BUBBLE_KEY = "gram-self-bubbles";
const WRAP_SECRET_KEY = "gram-history-backup-wrap-secret";

export class HistoryBackupClientError extends Error {
  readonly code: "needs-tap" | "needs-recovery" | "needs-device" | "wrong-key";
  constructor(code: HistoryBackupClientError["code"], message: string) {
    super(message);
    this.name = "HistoryBackupClientError";
    this.code = code;
  }
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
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

function keyStore(accountId: string) {
  return indexedDbKeyStore(`${accountId}:history-backup`);
}

async function cacheKey(accountId: string, raw: Uint8Array): Promise<void> {
  const store = keyStore(accountId);
  const wrap = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bufferOf(nonce) }, wrap, bufferOf(raw)));
  const packed = new Uint8Array(12 + cipher.byteLength);
  packed.set(nonce, 0);
  packed.set(cipher, 12);
  await store.put("wrapped-k", packed);
  await store.putKey("backup-wrap", wrap);
  const imported = await crypto.subtle.importKey("raw", bufferOf(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  await store.putKey("backup-k", imported);
}

async function loadCachedKey(accountId: string): Promise<Uint8Array | null> {
  const store = keyStore(accountId);
  const wrap = await store.getKey("backup-wrap");
  const packed = await store.get("wrapped-k");
  if (!wrap || !packed || packed.byteLength < 13) return null;
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: bufferOf(packed.subarray(0, 12)) }, wrap, bufferOf(packed.subarray(12))),
  );
  return plain;
}

function wrapSecret(accountId: string): Uint8Array {
  const existing = localStorage.getItem(`${WRAP_SECRET_KEY}:${accountId}`);
  const decoded = existing ? decodeBase64Url(existing) : null;
  if (decoded && decoded.byteLength === 32) return decoded;
  const secret = x25519.utils.randomSecretKey();
  localStorage.setItem(`${WRAP_SECRET_KEY}:${accountId}`, encodeBase64Url(secret));
  return secret;
}

async function sealToDevice(recipientPk: Uint8Array, key: Uint8Array): Promise<Uint8Array> {
  const eph = x25519.utils.randomSecretKey();
  const ephPk = x25519.getPublicKey(eph);
  const shared = x25519.getSharedSecret(eph, recipientPk);
  const wrapKey = hkdf(sha256, shared, undefined, new TextEncoder().encode("gram/history-backup/v1/device-wrap"), 32);
  const cryptoKey = await crypto.subtle.importKey("raw", bufferOf(wrapKey), { name: "AES-GCM" }, false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bufferOf(nonce) }, cryptoKey, bufferOf(key)));
  const out = new Uint8Array(32 + 12 + cipher.byteLength);
  out.set(ephPk, 0);
  out.set(nonce, 32);
  out.set(cipher, 44);
  return out;
}

async function openFromDevice(secret: Uint8Array, wrapped: Uint8Array): Promise<Uint8Array> {
  const shared = x25519.getSharedSecret(secret, wrapped.subarray(0, 32));
  const wrapKey = hkdf(sha256, shared, undefined, new TextEncoder().encode("gram/history-backup/v1/device-wrap"), 32);
  const cryptoKey = await crypto.subtle.importKey("raw", bufferOf(wrapKey), { name: "AES-GCM" }, false, ["decrypt"]);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bufferOf(wrapped.subarray(32, 44)) },
      cryptoKey,
      bufferOf(wrapped.subarray(44)),
    ),
  );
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

async function putWrapper(api: ApiClient, bytes: Uint8Array): Promise<void> {
  await api.historyBackupPutWrapper({
    ciphertext: encodeBase64Url(bytes),
    sha256: encodeBase64Url(sha256(bytes)),
  });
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

async function tryDeviceHandoff(api: ApiClient, accountId: string): Promise<Uint8Array | null> {
  const secret = wrapSecret(accountId);
  await api.historyBackupPutWrapKey({ wrapPk: encodeBase64Url(x25519.getPublicKey(secret)) });
  for (const blob of await listWrapperBytes(api)) {
    if (blob[0] !== 2) continue;
    try {
      return await openFromDevice(secret, blob.subarray(17));
    } catch {
      // Try the next wrapper.
    }
  }
  return null;
}

async function signBackupMessage(
  signer: BackupSigner,
  accountId: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const text = buildHistoryBackupUnlockText({ account: accountId, network: "mainnet" });
  return signer.signMessage(accountId, new TextEncoder().encode(text), { signal });
}

export async function enableHistoryBackup(input: {
  api: ApiClient;
  signer: BackupSigner;
  accountId: string;
  signal?: AbortSignal;
}): Promise<{ recoveryCode: string | null; deterministic: boolean }> {
  localStorage.setItem(`${ENABLED_KEY}:${input.accountId}`, "1");
  const key = generateHistoryBackupDek();
  const keyId = generateHistoryBackupKeyId();
  await cacheKey(input.accountId, key);
  const first = await signBackupMessage(input.signer, input.accountId, input.signal);
  const second = await signBackupMessage(input.signer, input.accountId, input.signal);
  let recoveryCode: string | null = null;
  if (signaturesMatch(first, second)) {
    const kek = deriveHistoryBackupKek({ signature: first, account: input.accountId, network: "mainnet" });
    const wrapped = await wrapHistoryBackupDek(kek, key, input.accountId, "signature");
    const check = await createHistoryBackupKeyCheck(key, input.accountId);
    const body = new Uint8Array(2 + wrapped.byteLength + check.byteLength);
    body[0] = wrapped.byteLength >> 8;
    body[1] = wrapped.byteLength & 0xff;
    body.set(wrapped, 2);
    body.set(check, 2 + wrapped.byteLength);
    await putWrapper(input.api, encodeWrapper(1, keyId, body));
  } else {
    const code = generateHistoryBackupRecoveryCode();
    const salt = generateHistoryBackupRecoveryCode();
    const kek = deriveHistoryBackupRecoveryKek({ code, salt, account: input.accountId });
    const wrapped = await wrapHistoryBackupDek(kek, key, input.accountId, "recovery");
    const body = new Uint8Array(salt.byteLength + wrapped.byteLength);
    body.set(salt, 0);
    body.set(wrapped, salt.byteLength);
    await putWrapper(input.api, encodeWrapper(3, keyId, body));
    recoveryCode = encodeBase64Url(code);
  }
  const secret = wrapSecret(input.accountId);
  await input.api.historyBackupPutWrapKey({ wrapPk: encodeBase64Url(x25519.getPublicKey(secret)) });
  await putWrapper(input.api, encodeWrapper(2, keyId, await sealToDevice(x25519.getPublicKey(secret), key)));
  await input.api.historyBackupPut({ enabled: true });
  await uploadLocalHistory(input.api, input.accountId, key);
  return { recoveryCode, deterministic: signaturesMatch(first, second) };
}

export async function handoffHistoryBackupKey(input: {
  api: ApiClient;
  accountId: string;
  recipientDeviceId: string;
  bindings: VerifiedBinding[];
}): Promise<void> {
  requireVerifiedBinding(input.bindings, input.accountId, input.recipientDeviceId);
  const key = await loadCachedKey(input.accountId);
  if (!key) throw new HistoryBackupClientError("needs-device", "this device does not hold the backup key");
  const keys = await input.api.historyBackupListWrapKeys();
  const recipient = keys.devices.find((device) => device.deviceId === input.recipientDeviceId);
  if (!recipient?.wrapPk) {
    throw new HistoryBackupClientError("needs-device", "the new device has not published a wrap key");
  }
  const sealed = await sealToDevice(decodeBase64Url(recipient.wrapPk)!, key);
  await putWrapper(input.api, encodeWrapper(2, generateHistoryBackupKeyId(), sealed));
  key.fill(0);
}

/** Silent path used after sign-in. Never calls the wallet signer. */
export async function trySilentHistoryBackupRestore(input: {
  api: ApiClient;
  accountId: string;
}): Promise<boolean> {
  if (await loadCachedKey(input.accountId)) return true;
  const handed = await tryDeviceHandoff(input.api, input.accountId);
  if (!handed) return false;
  await cacheKey(input.accountId, handed);
  await downloadHistory(input.api, input.accountId, handed);
  handed.fill(0);
  return true;
}

export async function restoreHistoryBackupWithTap(input: {
  api: ApiClient;
  signer: BackupSigner;
  accountId: string;
  recoveryCode?: string;
  signal?: AbortSignal;
}): Promise<Record<string, ChatBubble[]>> {
  let key = await loadCachedKey(input.accountId);
  if (!key) key = await tryDeviceHandoff(input.api, input.accountId);
  if (!key) {
    const signature = await signBackupMessage(input.signer, input.accountId, input.signal);
    const kek = deriveHistoryBackupKek({
      signature,
      account: input.accountId,
      network: "mainnet",
    });
    for (const blob of await listWrapperBytes(input.api)) {
      if (blob[0] !== 1) continue;
      const body = blob.subarray(17);
      const wrappedLen = ((body[0] ?? 0) << 8) | (body[1] ?? 0);
      try {
        const opened = await unwrapHistoryBackupDek(kek, body.subarray(2, 2 + wrappedLen), input.accountId, "signature");
        await verifyHistoryBackupKeyCheck(opened, input.accountId, body.subarray(2 + wrappedLen));
        key = opened;
        break;
      } catch {
        throw new HistoryBackupClientError(
          "wrong-key",
          "The wallet signature did not unlock this backup. Try another linked device or a recovery code.",
        );
      }
    }
  }
  if (!key && input.recoveryCode) {
    const code = decodeBase64Url(input.recoveryCode);
    if (!code) throw new HistoryBackupClientError("needs-recovery", "recovery code is not valid");
    for (const blob of await listWrapperBytes(input.api)) {
      if (blob[0] !== 3) continue;
      const body = blob.subarray(17);
      const kek = deriveHistoryBackupRecoveryKek({
        code,
        salt: body.subarray(0, 32),
        account: input.accountId,
      });
      key = await unwrapHistoryBackupDek(kek, body.subarray(32), input.accountId, "recovery");
      break;
    }
  }
  if (!key) {
    throw new HistoryBackupClientError(
      "needs-tap",
      "Open Gram on another linked device, or enter the recovery code.",
    );
  }
  await cacheKey(input.accountId, key);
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

async function uploadLocalHistory(api: ApiClient, accountId: string, key: Uint8Array): Promise<void> {
  const history = readLocalHistory(accountId);
  let index = 0;
  for (const [conversationId, bubbles] of Object.entries(history)) {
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
    const ciphertext = await encryptHistoryBackupChunk({
      backupKey: key,
      account: accountId,
      conversationId,
      chunkIndex: index + 1,
      plaintext: { v: 1, conversationId, messages },
    });
    await api.historyBackupPutChunk({
      ciphertext: encodeBase64Url(ciphertext),
      sha256: encodeBase64Url(sha256(ciphertext)),
    });
    index += 1;
  }
}

async function downloadHistory(
  api: ApiClient,
  accountId: string,
  key: Uint8Array,
): Promise<Record<string, ChatBubble[]>> {
  const listed = await api.historyBackupListChunks();
  const history = readLocalHistory(accountId);
  for (const chunk of listed.chunks) {
    const got = await api.historyBackupGetChunk(chunk.chunkId);
    const bytes = decodeBase64Url(got.ciphertext);
    if (!bytes) continue;
    let opened: Awaited<ReturnType<typeof decryptHistoryBackupChunk>> | null = null;
    try {
      opened = await decryptHistoryBackupChunk({
        backupKey: key,
        account: accountId,
        conversationId: "*",
        chunkIndex: chunk.seq,
        ciphertext: bytes,
      });
    } catch {
      continue;
    }
    if (!opened) continue;
    const restored = opened.messages.map((message) => ({
      from: String(message.from),
      text: typeof message.text === "string" ? message.text : undefined,
      id: typeof message.id === "string" ? message.id : undefined,
      sentAt: typeof message.sentAt === "string" ? message.sentAt : undefined,
      consensusTimestamp: typeof message.consensusTimestamp === "string" ? message.consensusTimestamp : undefined,
      topicId: typeof message.topicId === "string" ? message.topicId : undefined,
      sequence: typeof message.seq === "number" ? message.seq : undefined,
    }));
    const local = (history[opened.conversationId] ?? []).map((bubble) => ({
      conversationId: opened!.conversationId,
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
    void restored;
  }
  const self = history[accountId] ?? [];
  const rest = { ...history };
  delete rest[accountId];
  localStorage.setItem(`${BUBBLE_KEY}:${accountId}`, JSON.stringify(rest));
  localStorage.setItem(`${SELF_BUBBLE_KEY}:${accountId}`, JSON.stringify(self));
  return history;
}

export async function setHistoryBackupEnabledFlag(accountId: string, enabled: boolean): Promise<void> {
  localStorage.setItem(`${ENABLED_KEY}:${accountId}`, enabled ? "1" : "0");
}
