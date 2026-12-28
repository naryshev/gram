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
  buildBindingText,
  buildRevocationText,
  parseBindingText,
  parseRevocationText,
  deviceRevokeSigningBytes,
  type AccountId,
  type KeyRevokeBody,
  type LedgerMessage,
} from "@gram/protocol";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import type { LiveDirectory } from "./live-directory.js";
import type { MirrorClient } from "./mirror.js";
import { verifyWalletSignature } from "./wallet-verify.js";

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
  } else if (signerDeviceId === input.targetDeviceId && input.targetSigningPublicKey) {
    signerPublicKey = input.targetSigningPublicKey;
  }
  if (!signerPublicKey) return false;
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
}): Promise<VerifiedBinding | null> {
  if (input.message.topicId !== input.directoryTopic) return null;
  const envelope = decodeEnvelope(input.message.payload);
  if (!envelope || envelope.offchain) return null;
  if (envelope.kind === EnvelopeKind.KEY_BINDING) {
    const body = decodeKeyBindingBody(envelope.body);
    if (!body) return null;
    const binding = parseBindingText(body.text);
    if (!binding || binding.network !== "mainnet" || binding.dirTopic !== input.directoryTopic) return null;
    if (!issuedAtOk(binding.issuedAt, input.message.consensusTimestamp)) return null;
    if (!notExpired(binding.expiresAt)) return null;
    const key = await accountKey(input.mirror, binding.account);
    if (!key) return null;
    if ((key.type === "ED25519" ? "ed25519" : "ecdsa") !== body.kt) return null;
    const ok = await verifyWalletSignature({ text: body.text, signatureMapB64url: body.sig, key });
    if (!ok) return null;
    const raw = hexToBytes(binding.deviceSigningKeyHex);
    if (!raw || deriveDeviceId(raw) !== binding.deviceId) return null;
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
  const revocation = parseRevocationText(body.text);
  if (!revocation || revocation.network !== "mainnet" || revocation.dirTopic !== input.directoryTopic) {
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
  const text = buildBindingText({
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
  const signed = await input.session.signMessage(text);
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
  const text = buildRevocationText({
    network: "mainnet",
    account: input.session.accountId,
    deviceId: input.deviceId,
    deviceSigningKeyHex: input.deviceSigningKeyHex,
    dirTopic: input.directoryTopic,
    issuedAt: utcStamp(new Date()),
    nonce: nonceHex(),
  });
  const signed = await input.session.signMessage(text);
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

export async function verifyDirectoryBinding(input: {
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
}): Promise<VerifiedBinding | null> {
  if (input.topicId !== input.directoryTopic) return null;
  if (!Number.isSafeInteger(input.sequence) || input.sequence <= 0) return null;
  const bindingTs = parseConsensusTimestamp(input.consensusTimestamp);
  if (!bindingTs) return null;
  const binding = parseBindingText(input.text);
  if (!binding || binding.network !== "mainnet" || binding.dirTopic !== input.directoryTopic) return null;
  if (binding.account !== input.account || binding.deviceId !== input.deviceId) return null;
  if (!issuedAtOk(binding.issuedAt, input.consensusTimestamp)) return null;
  if (!notExpired(binding.expiresAt) && input.status === "active") return null;
  const key = await accountKey(input.mirror, binding.account);
  if (!key) return null;
  if ((key.type === "ED25519" ? "ed25519" : "ecdsa") !== input.keyType) return null;
  const ok = await verifyWalletSignature({ text: input.text, signatureMapB64url: input.sig, key });
  if (!ok) return null;
  const raw = hexToBytes(binding.deviceSigningKeyHex);
  if (!raw || deriveDeviceId(raw) !== binding.deviceId) return null;
  const id = `${binding.account}/${binding.deviceId}`;
  if (input.status === "revoked") {
    if (!input.revocation) return null;
    if (input.revocation.hcs.topicId !== input.directoryTopic) return null;
    if (
      !Number.isSafeInteger(input.revocation.hcs.sequence) ||
      input.revocation.hcs.sequence <= input.sequence
    ) {
      return null;
    }
    const revokeTs = parseConsensusTimestamp(input.revocation.hcs.consensusTimestamp);
    if (!revokeTs || compareConsensusTimestamps(revokeTs, bindingTs) < 0) return null;
    const envelopeBytes = decodeBase64Url(input.revocation.envelope);
    if (!envelopeBytes) return null;
    const envelope = decodeEnvelope(envelopeBytes);
    if (!envelope || envelope.offchain || envelope.kind !== EnvelopeKind.KEY_REVOKE) return null;
    const body = decodeKeyRevokeBody(envelope.body);
    if (!body) return null;
    const revocation = parseRevocationText(body.text);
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
    if (!issuedAtOk(revocation.issuedAt, input.revocation.hcs.consensusTimestamp)) return null;
    const revokeVerified = await verifyKeyRevokeSignature({
      body,
      account: binding.account,
      targetDeviceId: binding.deviceId,
      targetSigningPublicKey: raw,
      mirror: input.mirror,
      directory: input.directory,
      resolvedAccountKey: key,
    });
    if (!revokeVerified) return null;
    try {
      const seq = input.directory.revoke({
        network: "mainnet",
        account: binding.account,
        deviceId: binding.deviceId,
      });
      input.directory.note(seq, input.revocation.hcs.consensusTimestamp);
    } catch {
      // Not previously bound or already revoked locally.
    }
    input.revoked.add(id);
    input.activeDevices.get(binding.account)?.delete(binding.deviceId);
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

export function latestBinding(bindings: VerifiedBinding[], account: AccountId): VerifiedBinding | null {
  let found: VerifiedBinding | null = null;
  for (const binding of bindings) {
    if (binding.account === account) found = binding;
  }
  return found;
}
