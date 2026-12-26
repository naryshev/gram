import { decodeSignatureBase64Url } from "@gram/protocol";

export interface AccountKey {
  type: "ED25519" | "ECDSA_SECP256K1";
  keyHex: string;
}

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

/** Extract raw signature bytes from a Hedera SignatureMap protobuf, or return the bytes as-is. */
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

export async function verifyWalletSignature(input: {
  text: string;
  signatureMapB64url: string;
  key: AccountKey;
}): Promise<boolean> {
  const raw = decodeSignatureBase64Url(input.signatureMapB64url);
  if (!raw) return false;
  await import("../polyfills.js");
  const { PublicKey } = await import("@hiero-ledger/sdk");
  const publicKey =
    input.key.type === "ED25519"
      ? PublicKey.fromStringED25519(input.key.keyHex)
      : PublicKey.fromStringECDSA(input.key.keyHex);
  const message = hederaPrefixed(input.text);
  for (const signature of signaturesFromMap(raw)) {
    try {
      if (publicKey.verify(message, signature)) return true;
    } catch {
      // Try the next signature pair.
    }
  }
  return false;
}
