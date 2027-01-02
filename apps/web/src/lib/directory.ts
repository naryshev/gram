import {
  EnvelopeKind,
  decodeBase64Url,
  decodeEnvelope,
  decodeKeyBindingBody,
  decodeKeyRevokeBody,
  decodeSignatureBase64Url,
  deriveDeviceId,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
  parseBindingAny,
  parseRevocationAny,
  deviceRevokeSigningBytes,
  type AccountId,
  type KeyRevokeBody,
  type LedgerMessage,
} from "@gram/protocol";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import { LiveDirectory } from "./live-directory.js";
import type { MirrorClient } from "./mirror.js";
import { signWalletBinding, signWalletRevocation } from "./wallet-sign.js";
import { verifyWalletSignature } from "./wallet-verify.js";
import { isSmallOrderEd25519Key } from "./curve-fallback.js";
import { allowedWalletSigninDomains } from "./config.js";

export function isAllowedWalletSigninDomain(
  domain: string,
  allowed: readonly string[] = allowedWalletSigninDomains(),
): boolean {
  return allowed.includes(domain);
}

export interface VerifiedBinding {
  account: AccountId;
  deviceId: string;
  deviceSigningKeyHex: string;
  inboxTopic: string;
  sequence: number;
  consensusTimestamp: string;
}

export interface DirectoryScan {
  directory: LiveDirectory;
  bindings: VerifiedBinding[];
  revoked: Set<string>;
  cursor: number;
}

export interface DirectoryRevocationInput {
  envelope: string;
  hcs: {
    topicId: string;
    sequence: number;
    consensusTimestamp: string;
  };
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function parseConsensusTimestamp(ts: string): { seconds: number; nanos: number } | null {
  const match = /^(\d+)\.(\d{9})$/.exec(ts);
  if (!match) return null;
  const seconds = Number(match[1]);
  const nanos = Number(match[2]);
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isSafeInteger(nanos)) return null;
  return { seconds, nanos };
}

function compareConsensusTimestamps(
  a: { seconds: number; nanos: number },
  b: { seconds: number; nanos: number },
): number {
  if (a.seconds !== b.seconds) return a.seconds - b.seconds;
  return a.nanos - b.nanos;
}

function issuedAtOk(issuedAt: string, consensusTimestamp: string): boolean {
  const issued = Date.parse(issuedAt);
  const parsed = parseConsensusTimestamp(consensusTimestamp);
  if (!Number.isFinite(issued) || !parsed) return false;
  return issued <= parsed.seconds * 1000 + 5 * 60 * 1000;
}

function notExpired(expiresAt: string, now = Date.now()): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires > now;
}

async function accountKey(mirror: MirrorClient, account: string) {
  const row = await mirror.getAccount(account);
  if (!row || (row.keyType !== "ED25519" && row.keyType !== "ECDSA_SECP256K1") || !row.keyHex) {
    return null;
  }
  return { type: row.keyType, keyHex: row.keyHex };
}

async function verifyKeyRevokeSignature(input: {
  body: KeyRevokeBody;
  account: AccountId;
  targetDeviceId: string;
  targetSigningPublicKey?: Uint8Array;
  mirror: MirrorClient;
  directory: LiveDirectory;
  resolvedAccountKey?: { type: "ED25519" | "ECDSA_SECP256K1"; keyHex: string } | null;
  /**
   * Verified binding keys of same-account devices that were active at this
   * revocation's HCS sequence but are revoked by the time the snapshot is
   * replayed. Supplied only by {@link applyDirectorySnapshot}.
   */
  historicalSigners?: ReadonlyMap<string, Uint8Array>;
}): Promise<boolean> {
  const { body } = input;
  if (body.by === "wallet") {
    const key = input.resolvedAccountKey ?? (await accountKey(input.mirror, input.account));
    if (!key) return false;
    if ((key.type === "ED25519" ? "ed25519" : "ecdsa") !== body.kt) return false;
    return verifyWalletSignature({ text: body.text, signatureMapB64url: body.sig, key });
  }
  const signerDeviceId = body.signerDeviceId;
  const rawSig = decodeSignatureBase64Url(body.sig);
  if (!rawSig || rawSig.length !== 64) return false;
  let signerPublicKey: Uint8Array | undefined;
  const devices = await input.directory.activeDevices(input.account, input.directory.head());
  const signer = devices.find((device) => device.deviceId === signerDeviceId);
  if (signer) {
    signerPublicKey = signer.signaturePublicKey;
  } else if (input.historicalSigners?.has(signerDeviceId)) {
    signerPublicKey = input.historicalSigners.get(signerDeviceId);
  } else if (signerDeviceId === input.targetDeviceId && input.targetSigningPublicKey) {
    signerPublicKey = input.targetSigningPublicKey;
  }
  if (!signerPublicKey || isSmallOrderEd25519Key(signerPublicKey)) return false;
  await import("../polyfills.js");
  const { PublicKey } = await import("@hiero-ledger/sdk");
  const publicKey = PublicKey.fromBytesED25519(signerPublicKey);
  return publicKey.verify(deviceRevokeSigningBytes(body.text), rawSig);
}

function utcStamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function nonceHex(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function applyDirectoryMessage(input: {
  directory: LiveDirectory;
  mirror: MirrorClient;
  directoryTopic: string;
  message: LedgerMessage;
  activeDevices: Map<string, Set<string>>;
  revoked: Set<string>;
  allowedDomains?: readonly string[];
}): Promise<VerifiedBinding | null> {
  if (input.message.topicId !== input.directoryTopic) return null;
  const envelope = decodeEnvelope(input.message.payload);
  if (!envelope || envelope.offchain) return null;
  if (envelope.kind === EnvelopeKind.KEY_BINDING) {
    const body = decodeKeyBindingBody(envelope.body);
    if (!body) return null;
    const binding = parseBindingAny(body.text);
    if (!binding || binding.network !== "mainnet" || binding.dirTopic !== input.directoryTopic) return null;
    if (binding.version === 2 && !isAllowedWalletSigninDomain(binding.domain, input.allowedDomains)) return null;
    if (!issuedAtOk(binding.issuedAt, input.message.consensusTimestamp)) return null;
    if (!notExpired(binding.expiresAt)) return null;
    const key = await accountKey(input.mirror, binding.account);
    if (!key) return null;
    if ((key.type === "ED25519" ? "ed25519" : "ecdsa") !== body.kt) return null;
    const ok = await verifyWalletSignature({ text: body.text, signatureMapB64url: body.sig, key });
    if (!ok) return null;
    const raw = hexToBytes(binding.deviceSigningKeyHex);
    if (!raw || isSmallOrderEd25519Key(raw) || deriveDeviceId(raw) !== binding.deviceId) return null;
    const id = `${binding.account}/${binding.deviceId}`;
    if (input.revoked.has(id)) return null;
    const active = input.activeDevices.get(binding.account) ?? new Set<string>();
    if (!active.has(binding.deviceId) && active.size >= 5) return null;
    try {
      const seq = input.directory.bind({
        network: "mainnet",
        account: binding.account,
        deviceId: binding.deviceId,
        signaturePublicKey: raw,
      });
      input.directory.note(seq, input.message.consensusTimestamp);
    } catch {
      return null;
    }
    active.add(binding.deviceId);
    input.activeDevices.set(binding.account, active);
    return {
      account: binding.account,
      deviceId: binding.deviceId,
      deviceSigningKeyHex: binding.deviceSigningKeyHex,
      inboxTopic: binding.inboxTopic,
      sequence: input.message.lastSeq,
      consensusTimestamp: input.message.consensusTimestamp,
    };
  }
  if (envelope.kind !== EnvelopeKind.KEY_REVOKE) return null;
  const body = decodeKeyRevokeBody(envelope.body);
  if (!body) return null;
  const revocation = parseRevocationAny(body.text);
  if (!revocation || revocation.network !== "mainnet" || revocation.dirTopic !== input.directoryTopic) {
    return null;
  }
  if (revocation.version === 2 && (body.by !== "wallet" || !isAllowedWalletSigninDomain(revocation.domain, input.allowedDomains))) {
    return null;
  }
  if (!issuedAtOk(revocation.issuedAt, input.message.consensusTimestamp)) return null;
  const verified = await verifyKeyRevokeSignature({
    body,
    account: revocation.account,
    targetDeviceId: revocation.deviceId,
    mirror: input.mirror,
    directory: input.directory,
  });
  if (!verified) return null;
  try {
    const seq = input.directory.revoke({
      network: "mainnet",
      account: revocation.account,
      deviceId: revocation.deviceId,
    });
    input.directory.note(seq, input.message.consensusTimestamp);
  } catch {
    return null;
  }
  input.revoked.add(`${revocation.account}/${revocation.deviceId}`);
  input.activeDevices.get(revocation.account)?.delete(revocation.deviceId);
  return null;
}

export async function publishKeyBinding(input: {
  session: HederaWalletSession;
  mirror: MirrorClient;
  directoryTopic: string;
  inboxTopic: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  submit: (topicId: string, payload: Uint8Array) => Promise<void>;
}): Promise<void> {
  const account = await input.mirror.getAccount(input.session.accountId);
  if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
    throw new Error("This account key type cannot sign a Gram device binding.");
  }
  const issued = new Date();
  const expires = new Date(issued.getTime() + 179 * 24 * 60 * 60 * 1000);
  const signed = await signWalletBinding(input.session, {
    network: "mainnet",
    account: input.session.accountId,
    deviceId: input.deviceId,
    deviceSigningKeyHex: input.deviceSigningKeyHex,
    inboxTopic: input.inboxTopic,
    dirTopic: input.directoryTopic,
    issuedAt: utcStamp(issued),
    expiresAt: utcStamp(expires),
    nonce: nonceHex(),
  });
  const text = signed.text;
  const body = new Uint8Array(
    encodeKeyBindingBody({
      v: 1,
      kt: account.keyType === "ED25519" ? "ed25519" : "ecdsa",
      text,
      sig: signed.signatureMapB64url,
    }),
  );
  await input.submit(
    input.directoryTopic,
    encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_BINDING, offchain: false, body }),
  );
}

export async function publishKeyRevoke(input: {
  session: HederaWalletSession;
  mirror: MirrorClient;
  directoryTopic: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  submit: (topicId: string, payload: Uint8Array) => Promise<void>;
}): Promise<void> {
  const account = await input.mirror.getAccount(input.session.accountId);
  if (!account || (account.keyType !== "ED25519" && account.keyType !== "ECDSA_SECP256K1")) {
    throw new Error("This account key type cannot sign a Gram device revocation.");
  }
  const signed = await signWalletRevocation(input.session, {
    network: "mainnet",
    account: input.session.accountId,
    deviceId: input.deviceId,
    deviceSigningKeyHex: input.deviceSigningKeyHex,
    dirTopic: input.directoryTopic,
    issuedAt: utcStamp(new Date()),
    nonce: nonceHex(),
  });
  const text = signed.text;
  const body = new Uint8Array(
    encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: account.keyType === "ED25519" ? "ed25519" : "ecdsa",
      text,
      sig: signed.signatureMapB64url,
    }),
  );
  await input.submit(
    input.directoryTopic,
    encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
  );
}

interface DirectoryBindingInput {
  directory: LiveDirectory;
  mirror: MirrorClient;
  directoryTopic: string;
  account: AccountId;
  deviceId: string;
  text: string;
  sig: string;
  keyType: "ed25519" | "ecdsa";
  topicId: string;
  sequence: number;
  consensusTimestamp: string;
  status: "active" | "revoked";
  revocation?: DirectoryRevocationInput;
  activeDevices: Map<string, Set<string>>;
  revoked: Set<string>;
  allowedDomains?: readonly string[];
}

interface CheckedBinding {
  binding: NonNullable<ReturnType<typeof parseBindingAny>>;
  raw: Uint8Array;
  key: NonNullable<Awaited<ReturnType<typeof accountKey>>>;
  id: string;
}

/** Cryptographically verifies the wallet-signed KEY_BINDING of a directory entry. Does not mutate state. */
async function checkDirectoryBinding(
  input: DirectoryBindingInput,
  options: { allowExpired: boolean },
): Promise<CheckedBinding | null> {
  if (input.topicId !== input.directoryTopic) return null;
  if (!Number.isSafeInteger(input.sequence) || input.sequence <= 0) return null;
  const bindingTs = parseConsensusTimestamp(input.consensusTimestamp);
  if (!bindingTs) return null;
  const binding = parseBindingAny(input.text);
  if (!binding || binding.network !== "mainnet" || binding.dirTopic !== input.directoryTopic) return null;
  if (binding.version === 2 && !isAllowedWalletSigninDomain(binding.domain, input.allowedDomains)) return null;
  if (binding.account !== input.account || binding.deviceId !== input.deviceId) return null;
  if (!issuedAtOk(binding.issuedAt, input.consensusTimestamp)) return null;
  if (!options.allowExpired && !notExpired(binding.expiresAt) && input.status === "active") return null;
  const key = await accountKey(input.mirror, binding.account);
  if (!key) return null;
  if ((key.type === "ED25519" ? "ed25519" : "ecdsa") !== input.keyType) return null;
  const ok = await verifyWalletSignature({ text: input.text, signatureMapB64url: input.sig, key });
  if (!ok) return null;
  const raw = hexToBytes(binding.deviceSigningKeyHex);
  if (!raw || isSmallOrderEd25519Key(raw) || deriveDeviceId(raw) !== binding.deviceId) return null;
  return { binding, raw, key, id: `${binding.account}/${binding.deviceId}` };
}

interface CheckedRevocation {
  body: KeyRevokeBody;
  sequence: number;
  consensusTimestamp: string;
}

/**
 * Validates the signed KEY_REVOKE envelope structure, target binding, topic, and
 * sequence/timestamp ordering of a revoked entry. Does not check the signature.
 */
function checkRevocationEnvelope(
  input: DirectoryBindingInput,
  checked: CheckedBinding,
): CheckedRevocation | null {
  const { binding } = checked;
  if (!input.revocation) return null;
  if (input.revocation.hcs.topicId !== input.directoryTopic) return null;
  if (
    !Number.isSafeInteger(input.revocation.hcs.sequence) ||
    input.revocation.hcs.sequence <= input.sequence
  ) {
    return null;
  }
  const bindingTs = parseConsensusTimestamp(input.consensusTimestamp);
  const revokeTs = parseConsensusTimestamp(input.revocation.hcs.consensusTimestamp);
  if (!bindingTs || !revokeTs || compareConsensusTimestamps(revokeTs, bindingTs) < 0) return null;
  const envelopeBytes = decodeBase64Url(input.revocation.envelope);
  if (!envelopeBytes) return null;
  const envelope = decodeEnvelope(envelopeBytes);
  if (!envelope || envelope.offchain || envelope.kind !== EnvelopeKind.KEY_REVOKE) return null;
  const body = decodeKeyRevokeBody(envelope.body);
  if (!body) return null;
  const revocation = parseRevocationAny(body.text);
  if (
    !revocation ||
    revocation.network !== "mainnet" ||
    revocation.dirTopic !== input.directoryTopic ||
    revocation.account !== binding.account ||
    revocation.deviceId !== binding.deviceId ||
    revocation.deviceSigningKeyHex !== binding.deviceSigningKeyHex
  ) {
    return null;
  }
  if (revocation.version === 2 && (body.by !== "wallet" || !isAllowedWalletSigninDomain(revocation.domain, input.allowedDomains))) {
    return null;
  }
  if (!issuedAtOk(revocation.issuedAt, input.revocation.hcs.consensusTimestamp)) return null;
  return {
    body,
    sequence: input.revocation.hcs.sequence,
    consensusTimestamp: input.revocation.hcs.consensusTimestamp,
  };
}

function applyVerifiedRevocation(
  input: DirectoryBindingInput,
  checked: CheckedBinding,
  revocation: CheckedRevocation,
): void {
  try {
    const seq = input.directory.revoke({
      network: "mainnet",
      account: checked.binding.account,
      deviceId: checked.binding.deviceId,
    });
    input.directory.note(seq, revocation.consensusTimestamp);
  } catch {
    // Not previously bound or already revoked locally.
  }
  input.revoked.add(checked.id);
  input.activeDevices.get(checked.binding.account)?.delete(checked.binding.deviceId);
}

export async function verifyDirectoryBinding(
  input: DirectoryBindingInput & {
    /** See {@link applyDirectorySnapshot}. Only widens device-signer lookup to keys proven active at this revocation. */
    historicalSigners?: ReadonlyMap<string, Uint8Array>;
  },
): Promise<VerifiedBinding | null> {
  const checked = await checkDirectoryBinding(input, { allowExpired: false });
  if (!checked) return null;
  const { binding, raw, key, id } = checked;
  if (input.status === "revoked") {
    const revocation = checkRevocationEnvelope(input, checked);
    if (!revocation) return null;
    const revokeVerified = await verifyKeyRevokeSignature({
      body: revocation.body,
      account: binding.account,
      targetDeviceId: binding.deviceId,
      targetSigningPublicKey: raw,
      mirror: input.mirror,
      directory: input.directory,
      resolvedAccountKey: key,
      historicalSigners: input.historicalSigners,
    });
    if (!revokeVerified) return null;
    applyVerifiedRevocation(input, checked, revocation);
    return null;
  }
  if (input.revoked.has(id)) return null;
  const active = input.activeDevices.get(binding.account) ?? new Set<string>();
  if (!active.has(binding.deviceId) && active.size >= 5) return null;
  try {
    const seq = input.directory.bind({
      network: "mainnet",
      account: binding.account,
      deviceId: binding.deviceId,
      signaturePublicKey: raw,
    });
    input.directory.note(seq, input.consensusTimestamp);
  } catch {
    return null;
  }
  active.add(binding.deviceId);
  input.activeDevices.set(binding.account, active);
  return {
    account: binding.account,
    deviceId: binding.deviceId,
    deviceSigningKeyHex: binding.deviceSigningKeyHex,
    inboxTopic: binding.inboxTopic,
    sequence: input.sequence,
    consensusTimestamp: input.consensusTimestamp,
  };
}

export interface DirectorySnapshotDevice {
  deviceId: string;
  binding: { text: string; sig: string; keyType: "ed25519" | "ecdsa" };
  hcs: { topicId: string; sequence: number; consensusTimestamp: string };
  status: "active" | "revoked";
  revocation?: DirectoryRevocationInput;
}

interface SnapshotRevocation {
  input: DirectoryBindingInput;
  checked: CheckedBinding;
  revocation: CheckedRevocation;
}

/**
 * Replays one account's directory snapshot in causal HCS order, independent of
 * the order the API returned the rows in.
 *
 * 1. Every entry's wallet-signed KEY_BINDING is verified. Active entries are
 *    bound exactly as {@link verifyDirectoryBinding} does. Revoked entries are
 *    only recorded as signer candidates; they are never bound or activated here.
 * 2. Revoked entries carrying a structurally valid signed KEY_REVOKE are applied
 *    in ascending `revocation.hcs.sequence` order. A device-signed revocation is
 *    accepted when the signer is active in the local directory, or when the
 *    signer's binding is verified in this snapshot, was bound before the
 *    revocation, and the signer is not revoked before it: the signer's own
 *    verified revocation (in this snapshot) comes later, or, if the signer was
 *    already revoked locally and is absent from the snapshot, it is not reused.
 *
 * This makes sequential revocations (A revokes B at seq 10, C revokes A at seq
 * 20) verify regardless of row order, including on a fresh client that never
 * saw A while it was active. Revoked entries without a valid signed revocation
 * are never activated and never downgrade a locally active device.
 */
export async function applyDirectorySnapshot(input: {
  directory: LiveDirectory;
  mirror: MirrorClient;
  directoryTopic: string;
  account: AccountId;
  devices: readonly DirectorySnapshotDevice[];
  activeDevices: Map<string, Set<string>>;
  revoked: Set<string>;
  allowedDomains?: readonly string[];
}): Promise<VerifiedBinding[]> {
  const locallyRevokedAtStart = new Set(input.revoked);
  const ordered = [...input.devices].sort(
    (a, b) => a.hcs.sequence - b.hcs.sequence || a.deviceId.localeCompare(b.deviceId),
  );
  const verified: VerifiedBinding[] = [];
  const candidates = new Map<
    string,
    { publicKey: Uint8Array; bindSequence: number; status: "active" | "revoked" }
  >();
  const pending: SnapshotRevocation[] = [];

  for (const device of ordered) {
    const entry: DirectoryBindingInput = {
      directory: input.directory,
      mirror: input.mirror,
      directoryTopic: input.directoryTopic,
      account: input.account,
      deviceId: device.deviceId,
      text: device.binding.text,
      sig: device.binding.sig,
      keyType: device.binding.keyType,
      topicId: device.hcs.topicId,
      sequence: device.hcs.sequence,
      consensusTimestamp: device.hcs.consensusTimestamp,
      status: device.status,
      revocation: device.revocation,
      activeDevices: input.activeDevices,
      revoked: input.revoked,
      ...(input.allowedDomains ? { allowedDomains: input.allowedDomains } : {}),
    };
    if (device.status !== "revoked") {
      const binding = await verifyDirectoryBinding(entry);
      if (binding) verified.push(binding);
    }
    // Signer candidates: binding must be authentic. Expiry does not matter for a
    // key that signed a revocation while the device was active.
    const checked = await checkDirectoryBinding(entry, { allowExpired: true });
    if (!checked) continue;
    candidates.set(checked.binding.deviceId, {
      publicKey: checked.raw,
      bindSequence: device.hcs.sequence,
      status: device.status,
    });
    if (device.status !== "revoked") continue;
    const revocation = checkRevocationEnvelope(entry, checked);
    if (revocation) pending.push({ input: entry, checked, revocation });
  }

  pending.sort(
    (a, b) =>
      a.revocation.sequence - b.revocation.sequence ||
      a.checked.binding.deviceId.localeCompare(b.checked.binding.deviceId),
  );
  const revokedAtSequence = new Map<string, number>();
  for (const item of pending) {
    const revokeSequence = item.revocation.sequence;
    const historicalSigners = new Map<string, Uint8Array>();
    for (const [deviceId, candidate] of candidates) {
      if (candidate.bindSequence >= revokeSequence) continue;
      const id = `${input.account}/${deviceId}`;
      const replayedRevocation = revokedAtSequence.get(deviceId);
      if (replayedRevocation !== undefined) {
        if (replayedRevocation < revokeSequence) continue;
      } else if (locallyRevokedAtStart.has(id) && candidate.status !== "revoked") {
        // Revoked locally, but the snapshot claims it is active: do not reuse it as a signer.
        continue;
      } else if (locallyRevokedAtStart.has(id) && candidate.status === "revoked") {
        // Already revoked locally and its own revocation is not being replayed here
        // (missing or invalid envelope): its revocation sequence is unknown.
        const own = pending.find((other) => other.checked.binding.deviceId === deviceId);
        if (!own) continue;
      }
      historicalSigners.set(deviceId, candidate.publicKey);
    }
    const revokeVerified = await verifyKeyRevokeSignature({
      body: item.revocation.body,
      account: item.checked.binding.account,
      targetDeviceId: item.checked.binding.deviceId,
      targetSigningPublicKey: item.checked.raw,
      mirror: input.mirror,
      directory: input.directory,
      resolvedAccountKey: item.checked.key,
      historicalSigners,
    });
    if (!revokeVerified) continue;
    applyVerifiedRevocation(item.input, item.checked, item.revocation);
    revokedAtSequence.set(item.checked.binding.deviceId, revokeSequence);
  }
  return verified;
}

/** Verify a device's revocation using the already received directory snapshot. */
export async function verifyDeviceRevocation(input: {
  mirror: MirrorClient;
  directoryTopic: string;
  account: AccountId;
  deviceId: string;
  signingPublicKey: Uint8Array;
  devices: readonly DirectorySnapshotDevice[];
}): Promise<boolean> {
  try {
    const row = input.devices.find((device) => device.deviceId === input.deviceId);
    if (!row || row.status !== "revoked" || !row.revocation) return false;
    const binding = parseBindingAny(row.binding.text);
    const expected = [...input.signingPublicKey]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    if (
      !binding ||
      binding.account !== input.account ||
      binding.deviceId !== input.deviceId ||
      binding.deviceSigningKeyHex !== expected
    ) return false;
    const checkedRevoked = new Set<string>();
    await applyDirectorySnapshot({
      directory: new LiveDirectory(),
      mirror: input.mirror,
      directoryTopic: input.directoryTopic,
      account: input.account,
      devices: input.devices,
      activeDevices: new Map(),
      revoked: checkedRevoked,
    });
    return checkedRevoked.has(input.account + "/" + input.deviceId);
  } catch {
    return false;
  }
}

export function latestBinding(bindings: VerifiedBinding[], account: AccountId): VerifiedBinding | null {
  let found: VerifiedBinding | null = null;
  for (const binding of bindings) {
    if (binding.account === account) found = binding;
  }
  return found;
}

/** Verify an earlier binding before asking the wallet to revoke it during a device reset. */
export async function verifyResetPreviousDevice(input: {
  mirror: MirrorClient;
  directoryTopic: string;
  account: AccountId;
  device: DirectorySnapshotDevice;
}): Promise<{ deviceId: string; deviceSigningKeyHex: string; dirTopic: string } | null> {
  try {
    const checked = await checkDirectoryBinding(
      {
        directory: new LiveDirectory(),
        mirror: input.mirror,
        directoryTopic: input.directoryTopic,
        account: input.account,
        deviceId: input.device.deviceId,
        text: input.device.binding.text,
        sig: input.device.binding.sig,
        keyType: input.device.binding.keyType,
        topicId: input.device.hcs.topicId,
        sequence: input.device.hcs.sequence,
        consensusTimestamp: input.device.hcs.consensusTimestamp,
        status: input.device.status,
        revocation: input.device.revocation,
        activeDevices: new Map(),
        revoked: new Set(),
      },
      { allowExpired: true },
    );
    if (!checked) return null;
    return {
      deviceId: checked.binding.deviceId,
      deviceSigningKeyHex: checked.binding.deviceSigningKeyHex,
      dirTopic: input.directoryTopic,
    };
  } catch {
    return null;
  }
}
