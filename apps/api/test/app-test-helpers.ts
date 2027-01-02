import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeBase64Url } from "@gram/protocol";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

export const ADMIN_ACCOUNT = "0.0.9690555";
export const APP_ACCOUNT = "0.0.5001";
export const OTHER_ACCOUNT = "0.0.5002";
export const DOMAIN = "app.saucerswap.finance";
export const PROOF_URL = `https://${DOMAIN}/.well-known/gram-app.json`;
export const NOT_FOUND = JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } });

export type Ctx = Awaited<ReturnType<typeof setupApi>>;
export type ProofEntry = { status: number; body?: unknown; location?: string };

function hederaPrefixed(text: string): Uint8Array {
  const body = new TextEncoder().encode(text);
  const header = new TextEncoder().encode(`\x19Hedera Signed Message:\n${body.byteLength}`);
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header, 0);
  out.set(body, header.byteLength);
  return out;
}

function encodeSigMap(pubKey: Uint8Array, sig: Uint8Array): string {
  const prefix = pubKey.subarray(0, 6);
  const pairLen = 2 + prefix.length + 2 + sig.length;
  const out = new Uint8Array(2 + pairLen);
  let pos = 0;
  out[pos++] = 0x0a;
  out[pos++] = pairLen;
  out[pos++] = 0x0a;
  out[pos++] = prefix.length;
  out.set(prefix, pos);
  pos += prefix.length;
  out[pos++] = 0x1a;
  out[pos++] = sig.length;
  out.set(sig, pos);
  return encodeBase64Url(out);
}

export function signWallet(priv: Uint8Array, text: string): string {
  return encodeSigMap(ed25519.getPublicKey(priv), ed25519.sign(hederaPrefixed(text), priv));
}

export function makeWallet(ctx: Ctx, account: string) {
  const { secretKey, publicKey } = ed25519.keygen();
  ctx.fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: Buffer.from(publicKey).toString("hex") });
  return { priv: secretKey, pub: publicKey };
}

export function proofFetch(map: Map<string, ProofEntry>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const entry = map.get(url);
    if (!entry) return new Response("not found", { status: 404 });
    if (entry.status >= 300 && entry.status < 400) {
      return new Response(null, { status: entry.status, headers: entry.location ? { location: entry.location } : {} });
    }
    return new Response(JSON.stringify(entry.body ?? {}), { status: entry.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

export async function setup(proofs: Map<string, ProofEntry>, enabled = true) {
  const ctx = await setupApi({
    messagingAppsEnabled: enabled,
    messagingAdminAccounts: [ADMIN_ACCOUNT],
    domainProofFetch: proofFetch(proofs),
  });
  cleanups.push(async () => {
    await ctx.app.close();
    await ctx.sql.end();
  });
  return ctx;
}

export const cleanups: Array<() => Promise<void>> = [];

export async function registerPending(ctx: Ctx, account: string, wallet: { priv: Uint8Array }, name: string, domain = DOMAIN) {
  const chRes = await ctx.app.inject({
    method: "POST",
    url: "/v1/apps/registry/challenge",
    payload: { account, name, domains: [domain] },
  });
  const ch = chRes.json() as { challengeId: string; appId: string; text: string; expiresAt: string };
  if (chRes.statusCode !== 200) return { ch, status: chRes.statusCode, reg: chRes };
  const reg = await ctx.app.inject({
    method: "POST",
    url: "/v1/apps",
    payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text) },
  });
  return { ch, status: reg.statusCode, reg };
}

export async function adminAct(
  ctx: Ctx,
  adminAccess: string,
  adminWallet: { priv: Uint8Array },
  action: "approve" | "reject" | "suspend",
  appId: string,
  revision: number,
  extra: Record<string, unknown> = {},
) {
  const chRes = await ctx.app.inject({
    method: "POST",
    url: "/v1/admin/apps/challenge",
    headers: { authorization: `Bearer ${adminAccess}` },
    payload: { action, appId, revision, ...(action === "approve" ? { capabilities: extra.capabilities ?? ["context"] } : {}) },
  });
  const ch = chRes.json() as { challengeId: string; text: string };
  if (chRes.statusCode !== 200) return { status: chRes.statusCode, res: chRes, ch };
  const res = await ctx.app.inject({
    method: "POST",
    url: `/v1/admin/apps/${appId}/${action}`,
    headers: { authorization: `Bearer ${adminAccess}` },
    payload: { ...(action === "approve" ? { capabilities: ["context"] } : {}), revision, challengeId: ch.challengeId, walletSignature: signWallet(adminWallet.priv, ch.text), ...extra },
  });
  return { status: res.statusCode, res, ch };
}

export async function ownerLogin(ctx: Ctx, account: string) {
  return issueAccess(ctx, account, generateDevice());
}

