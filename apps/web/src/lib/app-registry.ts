import { ed25519 } from "@noble/curves/ed25519.js";
import { isSmallOrderEd25519Key } from "./curve-fallback.js";
import type { MirrorClient } from "./mirror.js";
import { verifyWalletSignature } from "./wallet-verify.js";
import { displayDomain, isAppId, isAppName, isDomain, primaryDomain } from "./app-text.js";
import { parseAccountId } from "./account.js";

export interface RegistryApp {
  appId: string;
  name: string;
  account: string;
  domains: string[];
  signingKeyId: string;
  signingPublicKey: Uint8Array;
}

export interface VerifiedApp {
  appId: string;
  name: string;
  account: string;
  domain: string;
  domains: string[];
  signingKeyId: string;
  signingPublicKey: Uint8Array;
}

const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DISCLAIMER =
  "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.";

export function decodeB64Url(value: unknown, expectedBytes?: number): Uint8Array | null {
  if (typeof value !== "string" || !B64URL_RE.test(value) || value.length % 4 === 1) return null;
  let binary: string;
  try {
    binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (encodeB64Url(bytes) !== value) return null;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return null;
  return bytes;
}

export function encodeB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

export async function keyIdOf(publicKey: Uint8Array): Promise<string> {
  return encodeB64Url((await sha256(publicKey)).subarray(0, 16));
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function registrationMatches(text: string, app: { appId: string; name: string; account: string; domains: string[]; signingKey: string }): boolean {
  if (text.endsWith("\n") || !/^[\x20-\x7E\n]+$/.test(text)) return false;
  const lines = text.split("\n");
  if (lines.length !== 12) return false;
  const server = lines[2]!.startsWith("server: ") ? lines[2]!.slice(8) : "";
  return (
    lines[0] === "gram: register notification dapp" &&
    lines[1] === "v: 1" &&
    isDomain(server) &&
    lines[3] === "network: mainnet" &&
    lines[4] === `dapp-id: ${app.appId}` &&
    lines[5] === `account: ${app.account}` &&
    lines[6] === `name: ${app.name}` &&
    lines[7] === `domains: ${app.domains.join(",")}` &&
    lines[8] === `signing-key-ed25519: ${app.signingKey}` &&
    /^nonce: [0-9a-f]{32}$/.test(lines[9]!) &&
    /^expires-at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(lines[10]!) &&
    lines[11] === DISCLAIMER
  );
}

function ed25519Verify(sig: Uint8Array, message: Uint8Array, key: Uint8Array): boolean {
  try {
    return ed25519.verify(sig, message, key, { zip215: false });
  } catch {
    return false;
  }
}

/**
 * Verifies a public registry entry: approved, signed registration text matching every
 * displayed field, signing-key proof of possession, and the owner wallet signature
 * against the owner's current Mirror Node key.
 */
export async function verifyRegistryApp(
  entry: unknown,
  expectedAppId: string,
  mirror: Pick<MirrorClient, "getAccount">,
): Promise<VerifiedApp | null> {
  const dapp = obj(entry);
  if (!dapp || !isAppId(expectedAppId) || dapp.dappId !== expectedAppId) return null;
  if (dapp.status !== "approved") return null;
  if (!isAppName(dapp.name) || typeof dapp.account !== "string" || !parseAccountId(dapp.account).ok) return null;
  if (!Array.isArray(dapp.domains) || dapp.domains.length < 1 || dapp.domains.length > 5) return null;
  const domains = dapp.domains as unknown[];
  if (!domains.every(isDomain)) return null;
  const sorted = [...(domains as string[])].sort();
  if (new Set(sorted).size !== sorted.length || sorted.some((d, i) => d !== domains[i])) return null;
  const signingKey = obj(dapp.signingKey);
  const registration = obj(dapp.registration);
  if (!signingKey || !registration || signingKey.alg !== "Ed25519") return null;
  if (typeof registration.text !== "string" || typeof registration.walletSignature !== "string") return null;
  if (registration.walletKeyType !== "ed25519" && registration.walletKeyType !== "ecdsa") return null;
  if (typeof registration.walletPublicKeyHex !== "string") return null;
  if (
    !registrationMatches(registration.text, {
      appId: expectedAppId,
      name: dapp.name,
      account: dapp.account,
      domains: sorted,
      signingKey: typeof signingKey.publicKey === "string" ? signingKey.publicKey : "",
    })
  ) {
    return null;
  }
  const signingPub = decodeB64Url(signingKey.publicKey, 32);
  if (!signingPub || isSmallOrderEd25519Key(signingPub)) return null;
  if (signingKey.keyId !== (await keyIdOf(signingPub))) return null;
  const pop = decodeB64Url(dapp.signingKeySignature, 64);
  if (!pop) return null;
  if (!ed25519Verify(pop, new TextEncoder().encode("gram/notify/register-key/v1\n" + registration.text), signingPub)) {
    return null;
  }
  const owner = await mirror.getAccount(dapp.account).catch(() => null);
  if (!owner || !owner.keyHex || owner.keyType === "UNSUPPORTED") return null;
  const expectedType = registration.walletKeyType === "ed25519" ? "ED25519" : "ECDSA_SECP256K1";
  if (owner.keyType !== expectedType) return null;
  if (owner.keyHex.toLowerCase() !== registration.walletPublicKeyHex.toLowerCase()) return null;
  const walletOk = await verifyWalletSignature({
    text: registration.text,
    signatureMapB64url: registration.walletSignature,
    key: { type: owner.keyType, keyHex: owner.keyHex },
  });
  if (!walletOk) return null;
  const domain = primaryDomain(sorted);
  if (!domain) return null;
  return {
    appId: expectedAppId,
    name: dapp.name,
    account: dapp.account,
    domain: displayDomain(domain),
    domains: sorted,
    signingKeyId: signingKey.keyId as string,
    signingPublicKey: signingPub,
  };
}

export function verifyEd25519(sig: Uint8Array, message: Uint8Array, key: Uint8Array): boolean {
  if (isSmallOrderEd25519Key(key)) return false;
  return ed25519Verify(sig, message, key);
}
