import { isValidAppDomain } from "@gram/api-client";
import {
  DOMAIN_PROOF_TIMEOUT_MS,
  DomainProofError,
  readBoundedBody,
  secureDomainProofFetch,
  withAbort,
} from "./domain-fetch.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { encodeBase64Url } from "@gram/protocol";

export const APP_CHALLENGE_TTL_MS = 300_000;
export const APP_API_KEY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const APP_NETWORK = "hedera:mainnet";

export const RESERVED_APP_NAMES = [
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

export function formatUtcSecond(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatUtcMillis(date: Date): string {
  return date.toISOString();
}

function isPrintableAsciiWithLf(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) continue;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function assertAscii(text: string): string {
  if (!isPrintableAsciiWithLf(text) || Buffer.byteLength(text, "utf8") !== text.length) {
    throw new Error("signed text must be printable ASCII");
  }
  return text;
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
    if (a.length > b.length) i += 1;
    else if (b.length > a.length) j += 1;
    else {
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
  for (const reserved of RESERVED_APP_NAMES) {
    const resSkel = confusableSkeleton(reserved);
    if (editDistanceAtMostOne(skel, resSkel) || skel.includes(resSkel)) return true;
  }
  for (const existing of approvedSkeletons) {
    if (editDistanceAtMostOne(skel, existing)) return true;
  }
  return false;
}

export function generateAppId(): string {
  return `dapp_${randomBytes(16).toString("hex")}`;
}

export function generateChallengeId(): string {
  return encodeBase64Url(randomBytes(16));
}

export function generateNonceHex(): string {
  return randomBytes(16).toString("hex");
}

export function buildAppRegistrationText(input: {
  domain: string;
  appId: string;
  account: string;
  name: string;
  domains: string[];
  nonce: string;
  expiresAt: string;
}): string {
  return assertAscii(
    [
      "gram: register app v1",
      `server: ${input.domain}`,
      "network: hedera:mainnet",
      `app-id: ${input.appId}`,
      `account: ${input.account}`,
      `name: ${input.name}`,
      `domains: ${[...input.domains].sort().join(",")}`,
      `nonce: ${input.nonce}`,
      `expires-at: ${input.expiresAt}`,
      "Signing this message registers the app and domains above with Gram. It does not move funds or authorize any transaction.",
    ].join("\n"),
  );
}

export type AdminAction = "approve" | "reject" | "suspend";

export function capabilitiesCsv(capabilities: readonly string[]): string {
  return [...capabilities].sort().join(",");
}

export function buildAppAdminText(input: {
  domain: string;
  action: AdminAction;
  appId: string;
  revision: number;
  capabilities: readonly string[];
  nonce: string;
  expiresAt: string;
}): string {
  const csv = input.action === "approve" ? capabilitiesCsv(input.capabilities) : "";
  return assertAscii(
    JSON.stringify([
      "gram/app/admin/v1",
      input.domain,
      APP_NETWORK,
      input.action,
      input.appId,
      String(input.revision),
      csv,
      input.nonce,
      input.expiresAt,
    ]),
  );
}

export function buildAppManageText(input: {
  domain: string;
  appId: string;
  action: string;
  revision: number;
  requestHash: string;
  nonce: string;
  expiresAt: string;
}): string {
  return assertAscii(
    JSON.stringify([
      "gram/app/manage/v1",
      input.domain,
      APP_NETWORK,
      input.appId,
      input.action,
      String(input.revision),
      input.requestHash,
      input.nonce,
      input.expiresAt,
    ]),
  );
}

export function buildAppRevokeAllText(input: {
  domain: string;
  appId: string;
  ownerAccount: string;
  nonce: string;
  expiresAt: string;
}): string {
  return assertAscii(
    JSON.stringify([
      "gram/app/keys/revoke-all/v1",
      input.domain,
      APP_NETWORK,
      input.appId,
      input.ownerAccount,
      input.nonce,
      input.expiresAt,
    ]),
  );
}

export function requestHash(value: unknown): string {
  return encodeBase64Url(createHash("sha256").update(JSON.stringify(value), "utf8").digest());
}

export function generateAppApiKey(): { keyId: string; apiKey: string; keyHash: string } {
  const keyId = randomBytes(16).toString("hex");
  const secret = encodeBase64Url(randomBytes(32));
  const apiKey = `gnk_${keyId}.${secret}`;
  return { keyId, apiKey, keyHash: hashAppApiKey(apiKey) };
}

export function hashAppApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

export function verifyAppApiKeyHash(apiKey: string, expectedHashHex: string): boolean {
  const actual = Buffer.from(hashAppApiKey(apiKey), "hex");
  const expected = Buffer.from(expectedHashHex, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function hashClientIp(secret: string, ip: string): string {
  return createHmac("sha256", secret).update(ip.trim().toLowerCase(), "utf8").digest("hex");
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
  expectedAppId: string,
  expectedAccount: string,
  fetchImpl: DomainProofFetch = secureDomainProofFetch,
): Promise<DomainProofResult> {
  if (!isValidAppDomain(domain)) return { domain, ok: false, reason: "address_rejected" };
  let currentUrl = new URL(`https://${domain}/.well-known/gram-app.json`);
  const expectedHost = domain.toLowerCase();
  const signal = AbortSignal.timeout(DOMAIN_PROOF_TIMEOUT_MS);

  for (let hop = 0; hop <= MAX_SAME_HOST_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await withAbort(
        fetchImpl(currentUrl.toString(), {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json" },
          signal,
        }),
        signal,
      );
    } catch (err) {
      return { domain, ok: false, reason: err instanceof DomainProofError ? err.reason : "fetch_failed" };
    }

    if (res.status !== 200) void res.body?.cancel().catch(() => undefined);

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
      if (
        nextUrl.protocol !== "https:" ||
        nextUrl.hostname.toLowerCase() !== expectedHost ||
        nextUrl.port !== "" ||
        nextUrl.username !== "" ||
        nextUrl.password !== ""
      ) {
        return { domain, ok: false, reason: "off_host_redirect" };
      }
      currentUrl = nextUrl;
      continue;
    }

    if (res.status !== 200) return { domain, ok: false, reason: `http_${res.status}` };

    let text: string;
    try {
      text = await readBoundedBody(res, signal);
    } catch (err) {
      return { domain, ok: false, reason: err instanceof DomainProofError ? err.reason : "fetch_failed" };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { domain, ok: false, reason: "invalid_json" };
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { domain, ok: false, reason: "invalid_body" };
    }
    const obj = body as Record<string, unknown>;
    if (obj.appId !== expectedAppId || obj.account !== expectedAccount) {
      return { domain, ok: false, reason: "proof_mismatch" };
    }
    return { domain, ok: true };
  }
  return { domain, ok: false, reason: "redirect_limit" };
}

export function isDefiniteDomainProofFailure(proof: DomainProofResult): boolean {
  return !proof.ok && ["proof_mismatch", "invalid_json", "invalid_body", "http_404", "http_410"].includes(proof.reason ?? "");
}
