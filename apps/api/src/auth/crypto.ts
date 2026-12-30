import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { decodeBase64Url, deriveDeviceId, encodeBase64Url } from "@gram/protocol";

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomNonce(): string {
  return encodeBase64Url(randomBytes(16));
}

export function hashToken(token: string): string {
  return encodeBase64Url(sha256(new TextEncoder().encode(token)));
}

export function deviceIdFromPk(devicePk: string): string {
  const raw = decodeBase64Url(devicePk);
  if (raw === null || raw.length !== 32) {
    throw new Error("devicePk must decode to 32 bytes");
  }
  return deriveDeviceId(raw);
}

export function verifyDeviceSignature(devicePk: string, text: string, sig: string): boolean {
  const pk = decodeBase64Url(devicePk);
  const signature = decodeBase64Url(sig);
  if (pk === null || pk.length !== 32 || signature === null || signature.length !== 64) {
    return false;
  }
  try {
    return ed25519.verify(signature, new TextEncoder().encode(text), pk);
  } catch {
    return false;
  }
}

export interface AuthChallengeBinding {
  network?: "mainnet";
  account: string;
  deviceId: string;
  origin?: string;
}

export function sanitizeAuthOrigin(rawOrigin: string | undefined): string | undefined {
  if (!rawOrigin) return undefined;
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || /[\r\n\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function buildAuthText(nonce: string, exp: string, binding?: AuthChallengeBinding): string {
  const lines = ["gram auth v1", `nonce:${nonce}`, `exp:${exp}`];
  if (binding) {
    lines.push(`network:${binding.network ?? "mainnet"}`);
    lines.push(`account:${binding.account}`);
    lines.push(`device:${binding.deviceId}`);
    const origin = sanitizeAuthOrigin(binding.origin);
    if (origin) lines.push(`origin:${origin}`);
  }
  return lines.join("\n");
}

export function formatExp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
