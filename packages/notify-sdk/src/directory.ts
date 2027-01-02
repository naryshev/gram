import type { DirectoryResponse, NotifyDeviceKey } from "@gram/api-client";
import {
  EnvelopeKind,
  decodeBase64Url,
  decodeEnvelope,
  decodeKeyRevokeBody,
  deriveDeviceId,
  deviceRevokeSigningBytes,
  parseBindingText,
  parseRevocationText,
} from "@gram/protocol";
import {
  buildNotifyDeviceKeyMessage,
  hexToBytes,
  isUsableEd25519Key,
  isUsableX25519Key,
  verifyEd25519Strict,
} from "./curves.js";
import { verifyHederaSignedMessage, type AccountPublicKey } from "./wallet-verify.js";

export interface VerifiedDirectoryBinding {
  account: string;
  deviceId: string;
  deviceSigningKeyHex: string;
}

export interface VerifiedNotifyRecipient {
  account: string;
  deviceId: string;
  x25519PublicKey: Uint8Array;
}

const MAX_DEVICES = 5;
const DEVICE_ID_RE = /^[0-9a-f]{16}$/;
const SIGNING_KEY_RE = /^[0-9a-f]{64}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function parseV2BindingText(text: string): {
  account: string;
  deviceId: string;
  deviceSigningKeyHex: string;
  expiresAt: string;
} | null {
  const lines = text.split("\n");
  if (lines.length !== 17 || lines[0] !== "gram: sign in and link device" || lines[1] !== "v: 2") {
    return null;
  }
  const field = (idx: number, key: string): string | null => {
    const line = lines[idx];
    const prefix = `${key}: `;
    return line && line.startsWith(prefix) ? line.slice(prefix.length) : null;
  };
  const network = field(3, "network");
  const account = field(4, "account");
  const deviceId = field(5, "device-id");
  const deviceSigningKeyHex = field(6, "device-signing-key-ed25519");
  const expiresAt = field(13, "expires-at");
  if (
    network !== "mainnet" ||
    !account ||
    !deviceId ||
    !DEVICE_ID_RE.test(deviceId) ||
    !deviceSigningKeyHex ||
    !SIGNING_KEY_RE.test(deviceSigningKeyHex) ||
    !expiresAt ||
    !TIMESTAMP_RE.test(expiresAt)
  ) {
    return null;
  }
  return { account, deviceId, deviceSigningKeyHex, expiresAt };
}

function parseAnyBindingText(text: string) {
  const v1 = parseBindingText(text);
  if (v1 && v1.network === "mainnet") {
    return {
      account: v1.account,
      deviceId: v1.deviceId,
      deviceSigningKeyHex: v1.deviceSigningKeyHex,
      expiresAt: v1.expiresAt,
    };
  }
  return parseV2BindingText(text);
}

export async function verifyDirectoryForNotify(input: {
  account: string;
  directory: DirectoryResponse;
  resolveAccountKey: (account: string) => Promise<AccountPublicKey | null>;
  nowMs?: number;
}): Promise<VerifiedDirectoryBinding[]> {
  const accountKey = await input.resolveAccountKey(input.account);
  if (!accountKey) return [];

  const nowMs = input.nowMs ?? Date.now();
  const ordered = [...input.directory.devices].sort((a, b) => a.hcs.sequence - b.hcs.sequence);
  const active = new Map<string, { binding: VerifiedDirectoryBinding; pubKey: Uint8Array }>();
  const revoked = new Set<string>();

  for (const entry of ordered) {
    const parsed = parseAnyBindingText(entry.binding.text);
    if (!parsed) continue;
    if (parsed.account !== input.account || parsed.deviceId !== entry.deviceId) continue;
    const rawKey = hexToBytes(parsed.deviceSigningKeyHex);
    if (!rawKey || !isUsableEd25519Key(rawKey)) continue;
    if (deriveDeviceId(rawKey) !== parsed.deviceId) continue;
    if (entry.binding.keyType !== accountKey.type) continue;
    if (
      !verifyHederaSignedMessage({
        text: entry.binding.text,
        signatureMapB64url: entry.binding.sig,
        key: accountKey,
      })
    ) {
      continue;
    }

    if (entry.status === "revoked") {
      if (!entry.revocation) continue;
      const envBytes = decodeBase64Url(entry.revocation.envelope);
      if (!envBytes) continue;
      const env = decodeEnvelope(envBytes);
      if (!env || env.offchain || env.kind !== EnvelopeKind.KEY_REVOKE) continue;
      const body = decodeKeyRevokeBody(env.body);
      if (!body) continue;
      const rev = parseRevocationText(body.text);
      if (!rev || rev.account !== input.account || rev.deviceId !== entry.deviceId) continue;
      let revOk = false;
      if (body.by === "wallet") {
        revOk = verifyHederaSignedMessage({
          text: body.text,
          signatureMapB64url: body.sig,
          key: accountKey,
        });
      } else {
        const sigBytes = decodeBase64Url(body.sig);
        const signerKey =
          body.signerDeviceId === entry.deviceId
            ? rawKey
            : active.get(body.signerDeviceId)?.pubKey ?? null;
        if (sigBytes && signerKey) {
          revOk = verifyEd25519Strict(signerKey, deviceRevokeSigningBytes(body.text), sigBytes);
        }
      }
      if (revOk) {
        revoked.add(entry.deviceId);
        active.delete(entry.deviceId);
      }
      continue;
    }

    if (revoked.has(entry.deviceId)) continue;
    const expiresMs = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    if (!active.has(entry.deviceId) && active.size >= MAX_DEVICES) continue;

    active.set(entry.deviceId, {
      binding: {
        account: parsed.account,
        deviceId: parsed.deviceId,
        deviceSigningKeyHex: parsed.deviceSigningKeyHex,
      },
      pubKey: rawKey,
    });
  }

  return [...active.values()].map((item) => item.binding);
}

export function verifyNotifyDeviceKeys(input: {
  account: string;
  devices: NotifyDeviceKey[];
  verifiedBindings: VerifiedDirectoryBinding[];
}): VerifiedNotifyRecipient[] {
  const byDevice = new Map<string, Uint8Array>();
  for (const b of input.verifiedBindings) {
    if (b.account !== input.account) continue;
    const raw = hexToBytes(b.deviceSigningKeyHex);
    if (!raw || !isUsableEd25519Key(raw)) continue;
    byDevice.set(b.deviceId, raw);
  }

  const out: VerifiedNotifyRecipient[] = [];
  const seen = new Set<string>();
  for (const dev of input.devices) {
    if (dev.account !== input.account || seen.has(dev.deviceId)) continue;
    const signingKey = byDevice.get(dev.deviceId);
    if (!signingKey) continue;
    const x25519Pub = decodeBase64Url(dev.publicKey);
    const sig = decodeBase64Url(dev.signature);
    if (!x25519Pub || !isUsableX25519Key(x25519Pub) || !sig || sig.length !== 64) continue;
    const msg = buildNotifyDeviceKeyMessage({
      account: dev.account,
      deviceId: dev.deviceId,
      publicKey: dev.publicKey,
    });
    if (!verifyEd25519Strict(signingKey, msg, sig)) continue;
    seen.add(dev.deviceId);
    out.push({
      account: dev.account,
      deviceId: dev.deviceId,
      x25519PublicKey: x25519Pub,
    });
  }
  return out;
}
