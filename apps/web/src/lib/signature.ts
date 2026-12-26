import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";

const HEX = /^[0-9a-fA-F]+$/;

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !HEX.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isInteger(byte)) return null;
    out[i] = byte;
  }
  return out;
}

function standardBase64ToBytes(value: string): Uint8Array | null {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  try {
    const binary = atob(padded + pad);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * Wallet adapter boundary (§6, §11.3): normalize wallet-native standard base64
 * or hex to unpadded base64url. Already-normalized b64url is returned as-is
 * after a decode/re-encode check.
 */
export function normalizeWalletSignature(walletOutput: string): string | null {
  const trimmed = walletOutput.trim();
  if (trimmed.length === 0) return null;

  // Prefer already-normalized unpadded base64url. Even-length hex is also in that
  // alphabet, so a valid base64url round-trip wins before the hex fallback.
  const asB64url = decodeBase64Url(trimmed);
  if (asB64url && encodeBase64Url(asB64url) === trimmed) {
    return trimmed;
  }

  if (HEX.test(trimmed) && trimmed.length % 2 === 0) {
    const bytes = hexToBytes(trimmed);
    return bytes ? encodeBase64Url(bytes) : null;
  }

  const standard = standardBase64ToBytes(trimmed);
  return standard ? encodeBase64Url(standard) : null;
}
