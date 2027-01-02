import { PublicKey } from "@hiero-ledger/sdk";
import { decodeSignatureBase64Url } from "@gram/protocol";
import type { AccountKey } from "@gram/ledger";
import { isUsableEd25519Key, verifyStrictEd25519 } from "./ed25519.js";

function hederaPrefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

function readVarint(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < bytes.length && shift <= 28) {
    const byte = bytes[index];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << shift;
    index += 1;
    if ((byte & 0x80) === 0) return { value, next: index };
    shift += 7;
  }
  return null;
}

export function signaturesFromMap(bytes: Uint8Array): Uint8Array[] {
  const found: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const key = readVarint(bytes, offset);
    if (!key) break;
    offset = key.next;
    const field = key.value >> 3;
    const wire = key.value & 7;
    if (wire === 2) {
      const len = readVarint(bytes, offset);
      if (!len) break;
      const start = len.next;
      const end = start + len.value;
      if (end > bytes.length) break;
      const slice = bytes.subarray(start, end);
      if (field === 1) found.push(...signaturesFromMap(slice));
      else if (field === 3 || field === 6) found.push(slice);
      offset = end;
      continue;
    }
    if (wire === 0) {
      const skip = readVarint(bytes, offset);
      if (!skip) break;
      offset = skip.next;
      continue;
    }
    break;
  }
  if (found.length === 0 && (bytes.length === 64 || bytes.length === 65)) return [bytes];
  return found;
}

export function verifyWalletSignature(input: {
  text: string;
  signatureMapB64url: string;
  key: AccountKey;
}): boolean {
  if (input.key.type === "UNSUPPORTED") return false;
  const raw = decodeSignatureBase64Url(input.signatureMapB64url);
  if (!raw) return false;
  const publicKey =
    input.key.type === "ED25519"
      ? PublicKey.fromStringED25519(input.key.keyHex)
      : PublicKey.fromStringECDSA(input.key.keyHex);
  const message = hederaPrefixed(input.text);
  // Use the raw key parsed by the SDK so every previously supported encoding still works.
  const edKey = input.key.type === "ED25519" ? Uint8Array.from(publicKey.toBytesRaw()) : null;
  if (edKey && !isUsableEd25519Key(edKey)) return false;
  for (const signature of signaturesFromMap(raw)) {
    try {
      const ok = edKey
        ? verifyStrictEd25519(edKey, message, signature)
        : publicKey.verify(message, signature);
      if (ok) return true;
    } catch {
      // Try the next signature pair.
    }
  }
  return false;
}

/** Checks the same raw mirror key that legacy wallet signature verification uses. */
export function isUsableWalletEd25519Key(keyHex: string): boolean {
  try {
    return isUsableEd25519Key(Uint8Array.from(PublicKey.fromStringED25519(keyHex).toBytesRaw()));
  } catch {
    return false;
  }
}

export function keyTypeFromMirror(key: AccountKey): "ed25519" | "ecdsa" | null {
  if (key.type === "ED25519") return "ed25519";
  if (key.type === "ECDSA_SECP256K1") return "ecdsa";
  return null;
}
