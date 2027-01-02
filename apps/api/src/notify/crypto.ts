import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { encodeBase64Url, decodeBase64Url } from "@gram/protocol";
import { isUsableEd25519Key, verifyStrictEd25519 } from "../crypto/wallet-signin.js";

const encoder = new TextEncoder();

export const NOTIFY_CHALLENGE_TTL_MS = 300_000;
export const NOTIFY_API_KEY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const NOTIFY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const NOTIFY_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const NOTIFY_TIMESTAMP_WINDOW_MS = 300_000;

export const RESERVED_NOTIFY_NAMES = [
  "gram",
  "hashpack",
  "hedera",
  "hiero",
  "support",
  "security",
  "wallet",
  "wallets",
  "kabila",
  "blade",
  "metamask",
  "ledger",
  "admin",
  "official",
  "system",
  "helpdesk",
] as const;

const LOW_ORDER_X25519_HEX = new Set<string>([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

export function formatUtcSecond(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isPrintableAsciiWithLf(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) continue;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function confusableSkeleton(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/0/g, "o")
    .replace(/[1i]/g, "l")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w");
}

export function editDistanceAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (a.length > b.length) {
      i += 1;
    } else if (b.length > a.length) {
      j += 1;
    } else {
      i += 1;
      j += 1;
    }
  }
  if (i < a.length || j < b.length) edits += 1;
  return edits <= 1;
}

export function isReservedOrConfusable(name: string, approvedSkeletons: readonly string[]): boolean {
  const skel = confusableSkeleton(name);
  if (skel.length === 0) return true;
  for (const reserved of RESERVED_NOTIFY_NAMES) {
    const resSkel = confusableSkeleton(reserved);
    if (editDistanceAtMostOne(skel, resSkel) || skel.includes(resSkel)) {
      return true;
    }
  }
  for (const existing of approvedSkeletons) {
    if (editDistanceAtMostOne(skel, existing)) {
      return true;
    }
  }
  return false;
}

export function isUsableX25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  const masked = new Uint8Array(key);
  masked[31] = masked[31]! & 0x7f;
  const maskedHex = Buffer.from(masked).toString("hex");
  const rawHex = Buffer.from(key).toString("hex");
  return !LOW_ORDER_X25519_HEX.has(maskedHex) && !LOW_ORDER_X25519_HEX.has(rawHex);
}

export function deriveSigningKeyId(ed25519PubKey: Uint8Array): string {
  const hash = createHash("sha256").update(ed25519PubKey).digest();
  return encodeBase64Url(hash.subarray(0, 16));
}

export function generateDappId(): string {
  return `dapp_${randomBytes(16).toString("hex")}`;
}

export function generateChallengeId(): string {
  return encodeBase64Url(randomBytes(16));
}

export function generateNonceHex(): string {
  return randomBytes(16).toString("hex");
}

export function buildDappRegistrationText(input: {
  domain: string;
  dappId: string;
  account: string;
  name: string;
  domains: string[];
  signingPublicKey: string;
  nonce: string;
  expiresAt: string;
}): string {
  const sortedDomains = [...input.domains].sort();
  const text = [
    "gram: register notification dapp",
    "v: 1",
    `server: ${input.domain}`,
    "network: mainnet",
    `dapp-id: ${input.dappId}`,
    `account: ${input.account}`,
    `name: ${input.name}`,
    `domains: ${sortedDomains.join(",")}`,
    `signing-key-ed25519: ${input.signingPublicKey}`,
    `nonce: ${input.nonce}`,
    `expires-at: ${input.expiresAt}`,
    "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.",
  ].join("\n");
  if (!isPrintableAsciiWithLf(text) || Buffer.byteLength(text, "utf8") !== text.length) {
    throw new Error("registration text must be printable ASCII plus LF");
  }
  return text;
}

export function buildDappRegistrationKeyProof(registrationText: string): Uint8Array {
  return encoder.encode(`gram/notify/register-key/v1\n${registrationText}`);
}

export function buildAdminActionText(input: {
  action: "approve" | "reject" | "suspend" | "setSenderClass";
  dappId: string;
  revision: number;
  nonce: string;
  expiresAt: string;
}): string {
  const text = JSON.stringify([
    "gram/notify/admin/v1",
    input.action,
    input.dappId,
    String(input.revision),
    input.nonce,
    input.expiresAt,
  ]);
  if (!isPrintableAsciiWithLf(text) || Buffer.byteLength(text, "utf8") !== text.length) {
    throw new Error("admin action text must be printable ASCII");
  }
  return text;
}

export function buildNotifyAuthKeyText(input: {
  domain: string;
  dappId: string;
  account: string;
  nonce: string;
  expiresAt: string;
}): string {
  const text = [
    "gram: issue notification api key v1",
    `server: ${input.domain}`,
    "network: hedera:mainnet",
    `dapp-id: ${input.dappId}`,
    `account: ${input.account}`,
    "scope: notify:send",
    `nonce: ${input.nonce}`,
    `expires-at: ${input.expiresAt}`,
  ].join("\n");
  if (!isPrintableAsciiWithLf(text) || Buffer.byteLength(text, "utf8") !== text.length) {
    throw new Error("auth key text must be printable ASCII plus LF");
  }
  return text;
}

export function buildNotifyRevokeAllText(input: {
  domain: string;
  dappId: string;
  account: string;
  nonce: string;
  expiresAt: string;
}): string {
  const text = [
    "gram: revoke all notification api keys v1",
    `server: ${input.domain}`,
    "network: hedera:mainnet",
    `dapp-id: ${input.dappId}`,
    `account: ${input.account}`,
    `nonce: ${input.nonce}`,
    `expires-at: ${input.expiresAt}`,
  ].join("\n");
  if (!isPrintableAsciiWithLf(text) || Buffer.byteLength(text, "utf8") !== text.length) {
    throw new Error("revoke-all text must be printable ASCII plus LF");
  }
  return text;
}

export function buildNotifyDeviceKeyMessage(input: {
  account: string;
  deviceId: string;
  publicKey: string;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      "gram/notify/device-key/v1",
      "hedera:mainnet",
      input.account,
      input.deviceId,
      input.publicKey,
    ]),
  );
}

export function verifyNotifyDeviceKeySignature(input: {
  deviceSigningKeyB64: string;
  account: string;
  deviceId: string;
  x25519PublicKeyB64: string;
  signatureB64: string;
}): boolean {
  const devicePub = decodeBase64Url(input.deviceSigningKeyB64);
  const x25519Pub = decodeBase64Url(input.x25519PublicKeyB64);
  const sig = decodeBase64Url(input.signatureB64);
  if (!devicePub || !isUsableEd25519Key(devicePub)) return false;
  if (!x25519Pub || !isUsableX25519Key(x25519Pub)) return false;
  if (!sig || sig.length !== 64) return false;
  const msg = buildNotifyDeviceKeyMessage({
    account: input.account,
    deviceId: input.deviceId,
    publicKey: input.x25519PublicKeyB64,
  });
  return verifyStrictEd25519(devicePub, msg, sig);
}

export function generateNotifyApiKey(): { keyId: string; apiKey: string; keyHash: string } {
  const keyId = randomBytes(16).toString("hex");
  const secret = encodeBase64Url(randomBytes(32));
  const apiKey = `gnk_${keyId}.${secret}`;
  return { keyId, apiKey, keyHash: hashNotifyApiKey(apiKey) };
}

export function hashNotifyApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function verifyNotifyApiKeyHash(apiKey: string, expectedHashHex: string): boolean {
  const actual = Buffer.from(hashNotifyApiKey(apiKey), "hex");
  const expected = Buffer.from(expectedHashHex, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export interface DomainProofResult {
  domain: string;
  ok: boolean;
  reason?: string;
}

export type DomainProofFetch = typeof fetch;

const MAX_SAME_HOST_REDIRECTS = 3;

export async function verifyDomainWellKnownProof(
  domain: string,
  expectedDappId: string,
  expectedAccount: string,
  fetchImpl: DomainProofFetch = fetch,
): Promise<DomainProofResult> {
  let currentUrl = new URL(`https://${domain}/.well-known/gram-notify.json`);
  const expectedHost = domain.toLowerCase();

  for (let hop = 0; hop <= MAX_SAME_HOST_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return { domain, ok: false, reason: "fetch_failed" };
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location || hop === MAX_SAME_HOST_REDIRECTS) {
        return { domain, ok: false, reason: "redirect_rejected" };
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return { domain, ok: false, reason: "redirect_invalid" };
      }
      if (nextUrl.protocol !== "https:" || nextUrl.hostname.toLowerCase() !== expectedHost || nextUrl.port !== "") {
        return { domain, ok: false, reason: "off_host_redirect" };
      }
      currentUrl = nextUrl;
      continue;
    }

    if (res.status !== 200) {
      return { domain, ok: false, reason: `http_${res.status}` };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { domain, ok: false, reason: "invalid_json" };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { domain, ok: false, reason: "invalid_body" };
    }
    const obj = body as Record<string, unknown>;
    if (obj.dappId !== expectedDappId || obj.account !== expectedAccount) {
      return { domain, ok: false, reason: "proof_mismatch" };
    }
    return { domain, ok: true };
  }

  return { domain, ok: false, reason: "redirect_limit" };
}
