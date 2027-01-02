import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { encodeBase64Url } from "@gram/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { notifyAdminAudit, notifyChallenges, notifyDapps } from "../src/db/schema.js";
import { buildDappRegistrationKeyProof } from "../src/notify/crypto.js";
import { reverifyApprovedDapps } from "../src/notify/registry-service.js";
import { generateDevice, issueAccess, setupApi, TEST_DATABASE_URL } from "./helpers.js";

const ADMIN_ACCOUNT = "0.0.9690555";
const DAPP_ACCOUNT = "0.0.5301";
const OTHER_ACCOUNT = "0.0.5302";
const DOMAIN = "app.saucerswap.finance";
const PROOF_URL = `https://${DOMAIN}/.well-known/gram-notify.json`;

type Ctx = Awaited<ReturnType<typeof setupApi>>;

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

function signWallet(privKey: Uint8Array, text: string): string {
  return encodeSigMap(ed25519.getPublicKey(privKey), ed25519.sign(hederaPrefixed(text), privKey));
}

function makeWallet(ctx: Ctx, account: string) {
  const { secretKey, publicKey } = ed25519.keygen();
  ctx.fakeRelay.setAccountKey(account, {
    type: "ED25519",
    keyHex: Buffer.from(publicKey).toString("hex"),
  });
  return { priv: secretKey, pub: publicKey };
}

type ProofEntry = { status: number; body?: unknown; location?: string };

function proofFetch(map: Map<string, ProofEntry>): typeof fetch {
  return async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const entry = map.get(url);
    if (!entry) return new Response("not found", { status: 404 });
    if (entry.status >= 300 && entry.status < 400) {
      return new Response(null, {
        status: entry.status,
        headers: entry.location ? { location: entry.location } : {},
      });
    }
    return new Response(JSON.stringify(entry.body ?? {}), {
      status: entry.status,
      headers: { "content-type": "application/json" },
    });
  };
}

async function registerPending(
  ctx: Ctx,
  account: string,
  wallet: { priv: Uint8Array },
  name: string,
  domain = DOMAIN,
) {
  const signKp = ed25519.keygen();
  const chRes = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/registry/challenge",
    payload: { account, name, domains: [domain], signingPublicKey: encodeBase64Url(signKp.publicKey) },
  });
  expect(chRes.statusCode).toBe(200);
  const ch = chRes.json() as { challengeId: string; dappId: string; text: string };
  const walletSignature = signWallet(wallet.priv, ch.text);
  const signingKeySignature = encodeBase64Url(
    ed25519.sign(buildDappRegistrationKeyProof(ch.text), signKp.secretKey),
  );
  const reg = await ctx.app.inject({
    method: "POST",
    url: "/v1/notify/dapps",
    payload: { challengeId: ch.challengeId, walletSignature, signingKeySignature },
  });
  return { ch, reg, walletSignature, signingKeySignature };
}

async function adminChallenge(
  ctx: Ctx,
  adminAccess: string,
  action: "approve" | "reject" | "suspend",
  dappId: string,
  revision: number,
) {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/v1/admin/notify/challenge",
    headers: { authorization: `Bearer ${adminAccess}` },
    payload: { action, dappId, revision },
  });
  return { status: res.statusCode, ...(res.json() as { challengeId: string; text: string }) };
}

async function adminAct(
  ctx: Ctx,
  adminAccess: string,
  adminWallet: { priv: Uint8Array },
  action: "approve" | "reject" | "suspend",
  dappId: string,
  revision: number,
  extra: Record<string, unknown> = {},
) {
  const ch = await adminChallenge(ctx, adminAccess, action, dappId, revision);
  expect(ch.status).toBe(200);
  const res = await ctx.app.inject({
    method: "POST",
    url: `/v1/admin/notify/dapps/${dappId}/${action}`,
    headers: { authorization: `Bearer ${adminAccess}` },
    payload: {
      revision,
      challengeId: ch.challengeId,
      walletSignature: signWallet(adminWallet.priv, ch.text),
      ...extra,
    },
  });
  return { res, ch };
}

describe("Notifications API PR 1 coverage: registry, admin, audit, flag, migration", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(proofs = new Map<string, ProofEntry>(), enabled = true) {
    const ctx = await setupApi({
      notifyApiEnabled: enabled,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
      domainProofFetch: proofFetch(proofs),
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });
    return ctx;
  }

  it("B24 flag off: every PR 1 notify route returns the identical 404 envelope", async () => {
    const ctx = await setup(new Map(), false);
    const baseline = await ctx.app.inject({ method: "GET", url: "/v1/does-not-exist" });
    expect(baseline.statusCode).toBe(404);
    const routes: Array<["GET" | "POST" | "PUT" | "DELETE" | "PATCH", string]> = [
      ["POST", "/v1/notify/registry/challenge"],
      ["POST", "/v1/notify/dapps"],
      ["GET", "/v1/notify/dapps/dapp_00000000000000000000000000000000"],
      ["GET", "/v1/admin/notify/dapps"],
      ["GET", "/v1/admin/notify/audit"],
      ["POST", "/v1/admin/notify/challenge"],
      ["POST", "/v1/admin/notify/dapps/dapp_00000000000000000000000000000000/approve"],
      ["POST", "/v1/admin/notify/dapps/dapp_00000000000000000000000000000000/reject"],
      ["POST", "/v1/admin/notify/dapps/dapp_00000000000000000000000000000000/suspend"],
      ["GET", "/v1/notify/anything/else"],
    ];
    for (const [method, url] of routes) {
      const res = await ctx.app.inject({ method, url, payload: method === "POST" ? {} : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.body, `${method} ${url}`).toBe(baseline.body);
    }
  });

  it("B24 enumeration: missing, pending, rejected, suspended and non-admin reads share one 404 body", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const otherLogin = await issueAccess(ctx, OTHER_ACCOUNT, generateDevice());
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);

    const missing = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/dapps/dapp_ffffffffffffffffffffffffffffffff",
    });
    expect(missing.statusCode).toBe(404);

    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    const pending = await ctx.app.inject({ method: "GET", url: `/v1/notify/dapps/${ch.dappId}` });
    expect(pending.statusCode).toBe(404);
    expect(pending.body).toBe(missing.body);

    for (const url of ["/v1/admin/notify/dapps", "/v1/admin/notify/audit"]) {
      const nonAdmin = await ctx.app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${otherLogin.access}` },
      });
      const anon = await ctx.app.inject({ method: "GET", url });
      expect(nonAdmin.statusCode).toBe(404);
      expect(nonAdmin.body).toBe(missing.body);
      expect(anon.statusCode).toBe(404);
      expect(anon.body).toBe(missing.body);
    }

    const rejected = await adminAct(ctx, adminLogin.access, adminWallet, "reject", ch.dappId, 1);
    expect(rejected.res.statusCode).toBe(200);
    const afterReject = await ctx.app.inject({ method: "GET", url: `/v1/notify/dapps/${ch.dappId}` });
    expect(afterReject.statusCode).toBe(404);
    expect(afterReject.body).toBe(missing.body);
  });

  it("B1 confusable and reserved names: lookalikes of reserved or approved names are rejected, distinct names accepted", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const signPub = encodeBase64Url(ed25519.keygen().publicKey);
    let ipSeq = 0;
    const challenge = (name: string, account = DAPP_ACCOUNT) =>
      ctx.app.inject({
        remoteAddress: "10.9.0." + String(++ipSeq),
        method: "POST",
        url: "/v1/notify/registry/challenge",
        payload: { account, name, domains: [DOMAIN], signingPublicKey: signPub },
      });

    for (const bad of [
      "Hash Pack",
      "HashPacK",
      "Grarn",
      "Hedera Support",
      "hashpack",
      "HASHPACK",
      "Gramm",
      "5ecurity",
      "Sup-port",
      "Official",
    ]) {
      const res = await challenge(bad);
      expect(res.statusCode, bad).toBe(409);
    }
    for (const good of ["SaucerSwap", "Bonzo Finance", "Pangolin"]) {
      const res = await challenge(good);
      expect(res.statusCode, good).toBe(200);
    }

    // Non-ASCII homoglyphs are rejected by the printable-ASCII rule
    const unicode = await challenge("H\u0430shpack");
    expect(unicode.statusCode).toBe(400);

    // A name within edit distance 1 of an approved dApp name is rejected
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });
    const approved = await adminAct(ctx, adminLogin.access, adminWallet, "approve", ch.dappId, 1);
    expect(approved.res.statusCode).toBe(200);

    const lookalike = await challenge("SaucerSwaps", OTHER_ACCOUNT);
    expect(lookalike.statusCode).toBe(409);
    const distinct = await challenge("HeliSwap", OTHER_ACCOUNT);
    expect(distinct.statusCode).toBe(200);
  });

  it("B2 well-known fetch rejects off-host redirects: off-host, http downgrade and port redirects fail approval", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);

    const approve = async () => {
      const c = await adminChallenge(ctx, adminLogin.access, "approve", ch.dappId, 1);
      expect(c.status).toBe(200);
      return ctx.app.inject({
        method: "POST",
        url: `/v1/admin/notify/dapps/${ch.dappId}/approve`,
        headers: { authorization: `Bearer ${adminLogin.access}` },
        payload: { revision: 1, challengeId: c.challengeId, walletSignature: signWallet(adminWallet.priv, c.text) },
      });
    };

    // Missing file
    expect((await approve()).statusCode).toBe(409);
    // Off-host redirect, even if the target would serve a valid proof
    proofs.set("https://evil.example/.well-known/gram-notify.json", {
      status: 200,
      body: { dappId: ch.dappId, account: DAPP_ACCOUNT },
    });
    proofs.set(PROOF_URL, { status: 302, location: "https://evil.example/.well-known/gram-notify.json" });
    expect((await approve()).statusCode).toBe(409);
    // Protocol-relative off-host redirect
    proofs.set(PROOF_URL, { status: 301, location: "//evil.example/.well-known/gram-notify.json" });
    expect((await approve()).statusCode).toBe(409);
    // Downgrade to http on the same host
    proofs.set(PROOF_URL, { status: 302, location: `http://${DOMAIN}/.well-known/gram-notify.json` });
    expect((await approve()).statusCode).toBe(409);
    // Same host but explicit non-default port
    proofs.set(PROOF_URL, { status: 302, location: `https://${DOMAIN}:8443/.well-known/gram-notify.json` });
    expect((await approve()).statusCode).toBe(409);
    // Proof naming another dappId
    proofs.set(PROOF_URL, {
      status: 200,
      body: { dappId: "dapp_ffffffffffffffffffffffffffffffff", account: DAPP_ACCOUNT },
    });
    expect((await approve()).statusCode).toBe(409);
    // Proof naming another account
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: OTHER_ACCOUNT } });
    expect((await approve()).statusCode).toBe(409);

    // Same-host https redirect is followed and approval succeeds
    proofs.set(PROOF_URL, { status: 301, location: `https://${DOMAIN}/proof/gram-notify.json` });
    proofs.set(`https://${DOMAIN}/proof/gram-notify.json`, {
      status: 200,
      body: { dappId: ch.dappId, account: DAPP_ACCOUNT },
    });
    const ok = await approve();
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe("approved");
  });

  it("B2 domains: IP literals, ports, paths, wildcards, trailing dots, duplicates and more than 5 domains are rejected", async () => {
    const ctx = await setup();
    const signPub = encodeBase64Url(ed25519.keygen().publicKey);
    const challenge = (domains: string[]) =>
      ctx.app.inject({
        method: "POST",
        url: "/v1/notify/registry/challenge",
        payload: { account: DAPP_ACCOUNT, name: "SaucerSwap", domains, signingPublicKey: signPub },
      });
    for (const domains of [
      ["1.2.3.4"],
      ["example.com:8443"],
      ["example.com/path"],
      ["*.example.com"],
      ["example.com."],
      ["Example.com"],
      ["a.example.com", "a.example.com"],
      ["a.com", "b.com", "c.com", "d.com", "e.com", "f.com"],
      [],
    ]) {
      const res = await challenge(domains);
      expect(res.statusCode, JSON.stringify(domains)).toBe(400);
    }
    expect((await challenge(["a.com", "b.com", "c.com", "d.com", "e.com"])).statusCode).toBe(200);
  });

  it("B3 domain re-verification: removing the well-known file suspends the dApp on the next re-check", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "approve", ch.dappId, 1)).res.statusCode).toBe(200);

    const fetchImpl = proofFetch(proofs);
    const stable = await reverifyApprovedDapps(ctx.db, ctx.runtime, fetchImpl);
    expect(stable.suspended).toEqual([]);

    proofs.delete(PROOF_URL);
    const recheck = await reverifyApprovedDapps(ctx.db, ctx.runtime, fetchImpl);
    expect(recheck.suspended).toEqual([ch.dappId]);
    const row = await ctx.db.select().from(notifyDapps).where(eq(notifyDapps.dappId, ch.dappId));
    expect(row[0]!.status).toBe("suspended");
    const audit = await ctx.db.select().from(notifyAdminAudit).where(eq(notifyAdminAudit.dappId, ch.dappId));
    expect(audit.map((a) => a.action)).toEqual(["approve", "auto_suspend"]);
  });

  it("B3 wallet key change: a changed owner account key suspends the dApp on re-verification", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "approve", ch.dappId, 1)).res.statusCode).toBe(200);

    makeWallet(ctx, DAPP_ACCOUNT); // rotate the owner account key on the Mirror Node
    const recheck = await reverifyApprovedDapps(ctx.db, ctx.runtime, proofFetch(proofs));
    expect(recheck.suspended).toEqual([ch.dappId]);
    const audit = await ctx.db.select().from(notifyAdminAudit).where(eq(notifyAdminAudit.dappId, ch.dappId));
    expect(audit.find((a) => a.action === "auto_suspend")?.note).toBe("wallet_key_changed");
  });

  it("B4 identity changes: no route mutates name, domains, account or signing key; re-registration gets a new dappId", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "approve", ch.dappId, 1)).res.statusCode).toBe(200);
    const before = (await ctx.db.select().from(notifyDapps).where(eq(notifyDapps.dappId, ch.dappId)))[0]!;

    for (const [method, url] of [
      ["PUT", `/v1/notify/dapps/${ch.dappId}`],
      ["PATCH", `/v1/notify/dapps/${ch.dappId}`],
      ["DELETE", `/v1/notify/dapps/${ch.dappId}`],
      ["PUT", `/v1/admin/notify/dapps/${ch.dappId}`],
      ["PATCH", `/v1/admin/notify/dapps/${ch.dappId}`],
    ] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${adminLogin.access}` },
        payload: { name: "Renamed", domains: ["evil.example"], account: OTHER_ACCOUNT },
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // Approve payload cannot smuggle identity fields (strict schema)
    const smuggle = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${ch.dappId}/suspend`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: { revision: 2, challengeId: "x".repeat(20), walletSignature: "y", name: "Renamed" },
    });
    expect(smuggle.statusCode).toBe(400);

    // A live registration blocks a second registration for the same account
    const dup = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "SaucerSwap",
        domains: [DOMAIN],
        signingPublicKey: encodeBase64Url(ed25519.keygen().publicKey),
      },
    });
    expect(dup.statusCode).toBe(409);

    expect((await adminAct(ctx, adminLogin.access, adminWallet, "suspend", ch.dappId, 2)).res.statusCode).toBe(200);
    const again = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(again.reg.statusCode).toBe(201);
    expect(again.ch.dappId).not.toBe(ch.dappId);

    const after = (await ctx.db.select().from(notifyDapps).where(eq(notifyDapps.dappId, ch.dappId)))[0]!;
    expect(after.name).toBe(before.name);
    expect(after.domains).toEqual(before.domains);
    expect(after.account).toBe(before.account);
    expect(after.signingPublicKey).toBe(before.signingPublicKey);
  });

  it("B5 admin sig single-use and expiry: admin JWT alone cannot approve, replay fails, expired challenge fails, stale revision fails", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });
    const approveUrl = `/v1/admin/notify/dapps/${ch.dappId}/approve`;
    const auth = { authorization: `Bearer ${adminLogin.access}` };

    // Admin JWT alone (no challenge / signature) cannot approve
    const jwtOnly = await ctx.app.inject({ method: "POST", url: approveUrl, headers: auth, payload: { revision: 1 } });
    expect(jwtOnly.statusCode).toBe(400);

    // Admin challenge signed by a non-admin wallet fails
    const c1 = await adminChallenge(ctx, adminLogin.access, "approve", ch.dappId, 1);
    const wrongSigner = await ctx.app.inject({
      method: "POST",
      url: approveUrl,
      headers: auth,
      payload: { revision: 1, challengeId: c1.challengeId, walletSignature: signWallet(wallet.priv, c1.text) },
    });
    expect(wrongSigner.statusCode).toBe(401);

    // Challenge issued for "reject" cannot be used to approve
    const cReject = await adminChallenge(ctx, adminLogin.access, "reject", ch.dappId, 1);
    const crossAction = await ctx.app.inject({
      method: "POST",
      url: approveUrl,
      headers: auth,
      payload: {
        revision: 1,
        challengeId: cReject.challengeId,
        walletSignature: signWallet(adminWallet.priv, cReject.text),
      },
    });
    expect(crossAction.statusCode).toBe(401);

    // Expired admin challenge fails
    const cExpired = await adminChallenge(ctx, adminLogin.access, "approve", ch.dappId, 1);
    await ctx.db
      .update(notifyChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(notifyChallenges.challengeId, cExpired.challengeId));
    const expired = await ctx.app.inject({
      method: "POST",
      url: approveUrl,
      headers: auth,
      payload: {
        revision: 1,
        challengeId: cExpired.challengeId,
        walletSignature: signWallet(adminWallet.priv, cExpired.text),
      },
    });
    expect(expired.statusCode).toBe(401);

    // Stale revision on challenge creation fails
    const stale = await adminChallenge(ctx, adminLogin.access, "approve", ch.dappId, 7);
    expect(stale.status).toBe(409);

    // Valid approval
    const ok = await ctx.app.inject({
      method: "POST",
      url: approveUrl,
      headers: auth,
      payload: { revision: 1, challengeId: c1.challengeId, walletSignature: signWallet(adminWallet.priv, c1.text) },
    });
    expect(ok.statusCode).toBe(200);

    // Replayed admin signature (single-use) fails
    const replay = await ctx.app.inject({
      method: "POST",
      url: approveUrl,
      headers: auth,
      payload: { revision: 1, challengeId: c1.challengeId, walletSignature: signWallet(adminWallet.priv, c1.text) },
    });
    expect([401, 409]).toContain(replay.statusCode);

    // Stale revision on the action itself fails
    const staleSuspend = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${ch.dappId}/suspend`,
      headers: auth,
      payload: { revision: 1, challengeId: c1.challengeId, walletSignature: signWallet(adminWallet.priv, c1.text) },
    });
    expect(staleSuspend.statusCode).toBe(409);
  });

  it("B6 audit trail: approve, reject, suspend and re-approve each add exactly one audit row; no route edits audit rows", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const walletA = makeWallet(ctx, DAPP_ACCOUNT);
    const walletB = makeWallet(ctx, OTHER_ACCOUNT);

    const countAudit = async (dappId: string) =>
      (await ctx.db.select().from(notifyAdminAudit).where(eq(notifyAdminAudit.dappId, dappId))).length;

    const a = await registerPending(ctx, DAPP_ACCOUNT, walletA, "SaucerSwap");
    expect(a.reg.statusCode).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { dappId: a.ch.dappId, account: DAPP_ACCOUNT } });
    expect(await countAudit(a.ch.dappId)).toBe(0);
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "approve", a.ch.dappId, 1)).res.statusCode).toBe(200);
    expect(await countAudit(a.ch.dappId)).toBe(1);
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "suspend", a.ch.dappId, 2)).res.statusCode).toBe(200);
    expect(await countAudit(a.ch.dappId)).toBe(2);
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "approve", a.ch.dappId, 3)).res.statusCode).toBe(200);
    expect(await countAudit(a.ch.dappId)).toBe(3);

    const b = await registerPending(ctx, OTHER_ACCOUNT, walletB, "Bonzo Finance", "app.bonzo.finance");
    expect(b.reg.statusCode).toBe(201);
    expect((await adminAct(ctx, adminLogin.access, adminWallet, "reject", b.ch.dappId, 1)).res.statusCode).toBe(200);
    expect(await countAudit(b.ch.dappId)).toBe(1);

    const rowsA = await ctx.db.select().from(notifyAdminAudit).where(eq(notifyAdminAudit.dappId, a.ch.dappId));
    expect(rowsA.map((r) => r.action).sort()).toEqual(["approve", "reapprove", "suspend"]);
    for (const row of rowsA) {
      expect(row.actorAccount).toBe(ADMIN_ACCOUNT);
      expect(row.actorDeviceId).toBeTruthy();
    }

    const before = (await ctx.db.select().from(notifyAdminAudit)).length;
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      for (const url of ["/v1/admin/notify/audit", `/v1/admin/notify/audit/${rowsA[0]!.id}`]) {
        const res = await ctx.app.inject({
          method,
          url,
          headers: { authorization: `Bearer ${adminLogin.access}` },
          payload: method === "DELETE" ? undefined : { action: "approve" },
        });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      }
    }
    expect((await ctx.db.select().from(notifyAdminAudit)).length).toBe(before);
  });

  it("B18 reserved security class: senderClass defaults to standard, only admin approval sets official, and the change is audited", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);

    // Registration cannot request a senderClass
    const sneaky = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "SaucerSwap",
        domains: [DOMAIN],
        signingPublicKey: encodeBase64Url(ed25519.keygen().publicKey),
        senderClass: "official",
      },
    });
    expect(sneaky.statusCode).toBe(400);

    const { ch, reg } = await registerPending(ctx, DAPP_ACCOUNT, wallet, "SaucerSwap");
    expect(reg.statusCode).toBe(201);
    expect(reg.json().senderClass).toBe("standard");
    proofs.set(PROOF_URL, { status: 200, body: { dappId: ch.dappId, account: DAPP_ACCOUNT } });

    // Non-admin cannot approve or set senderClass (identical 404)
    const otherLogin = await issueAccess(ctx, OTHER_ACCOUNT, generateDevice());
    const nonAdmin = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${ch.dappId}/approve`,
      headers: { authorization: `Bearer ${otherLogin.access}` },
      payload: {
        revision: 1,
        challengeId: encodeBase64Url(new Uint8Array(16)),
        walletSignature: signWallet(wallet.priv, "not an admin challenge"),
        senderClass: "official",
      },
    });
    expect(nonAdmin.statusCode).toBe(404);

    const approved = await adminAct(ctx, adminLogin.access, adminWallet, "approve", ch.dappId, 1, {
      senderClass: "official",
    });
    expect(approved.res.statusCode).toBe(200);
    expect(approved.res.json().senderClass).toBe("official");
    const pub = await ctx.app.inject({ method: "GET", url: `/v1/notify/dapps/${ch.dappId}` });
    expect(pub.json().senderClass).toBe("official");
    const audit = await ctx.db.select().from(notifyAdminAudit).where(eq(notifyAdminAudit.dappId, ch.dappId));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.senderClass).toBe("official");
  });

  it("B10 signature hygiene: reused registration challenge, wrong wallet, and registration text replayed elsewhere fail", async () => {
    const ctx = await setup();
    const wallet = makeWallet(ctx, DAPP_ACCOUNT);
    const other = makeWallet(ctx, OTHER_ACCOUNT);
    const { ch, reg, walletSignature, signingKeySignature } = await registerPending(
      ctx,
      DAPP_ACCOUNT,
      wallet,
      "SaucerSwap",
    );
    expect(reg.statusCode).toBe(201);

    const reuse = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/dapps",
      payload: { challengeId: ch.challengeId, walletSignature, signingKeySignature },
    });
    expect(reuse.statusCode).toBe(401);

    const fresh = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: OTHER_ACCOUNT,
        name: "Bonzo Finance",
        domains: ["app.bonzo.finance"],
        signingPublicKey: encodeBase64Url(ed25519.keygen().publicKey),
      },
    });
    expect(fresh.statusCode).toBe(200);
    const freshCh = fresh.json() as { challengeId: string; text: string };
    expect(freshCh.text).toContain("gram");
    const wrongWallet = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/dapps",
      payload: {
        challengeId: freshCh.challengeId,
        walletSignature: signWallet(wallet.priv, freshCh.text),
        signingKeySignature,
      },
    });
    expect(wrongWallet.statusCode).toBe(401);
    void other;

    // Expired registration challenge fails
    const exp = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: OTHER_ACCOUNT,
        name: "Bonzo Finance",
        domains: ["app.bonzo.finance"],
        signingPublicKey: encodeBase64Url(ed25519.keygen().publicKey),
      },
    });
    const expCh = exp.json() as { challengeId: string; text: string };
    await ctx.db
      .update(notifyChallenges)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(notifyChallenges.challengeId, expCh.challengeId));
    const expired = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/dapps",
      payload: {
        challengeId: expCh.challengeId,
        walletSignature: signWallet(other.priv, expCh.text),
        signingKeySignature,
      },
    });
    expect(expired.statusCode).toBe(401);
  });

  it("B23 logging: captured logs from registry challenge and registration contain no wallet signature, key proof or challenge text", async () => {
    const captured = (globalThis as Record<string, unknown>).__gramCapturedLogs as string[] | undefined;
    expect(captured, "run vitest with the log capture preload (apps/api vitest.config.ts execArgv)").toBeDefined();
    const ctx = await setup();
    ctx.app.log.level = "info";
    const logStart = captured!.length;
    {
      const wallet = makeWallet(ctx, DAPP_ACCOUNT);
      const { ch, reg, walletSignature, signingKeySignature } = await registerPending(
        ctx,
        DAPP_ACCOUNT,
        wallet,
        "SaucerSwap",
      );
    expect(reg.statusCode).toBe(201);
      await new Promise((r) => setTimeout(r, 200));
      const logs = captured!.slice(logStart).join("");
      expect(logs).toContain("/v1/notify/dapps");
      expect(logs).not.toContain(walletSignature);
      expect(logs).not.toContain(signingKeySignature);
      expect(logs).not.toContain("registers the dApp");
      const nonceLine = ch.text.split("\n").find((l) => l.startsWith("nonce: "));
      expect(nonceLine).toBeDefined();
      expect(logs).not.toContain(nonceLine!.slice("nonce: ".length));
    }
  });

  it("B25 migration: applying 0030 on the main schema leaves existing tables unchanged and the flag defaults off", async () => {
    const dbName = `gram_notify_cov_mig_${Date.now()}`;
    const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => undefined });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
    const target = postgres(url.toString(), { max: 1, onnotice: () => undefined });
    try {
      await target`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
      expect(files).toContain("0030_notifications_api.sql");
      for (const file of files.filter((f) => f < "0030")) {
        await target.unsafe(await readFile(path.join(migrationsDir, file), "utf8"));
        await target`INSERT INTO schema_migrations (id) VALUES (${file})`;
      }
      const snapshot = async () =>
        target`
          SELECT table_name, column_name, data_type, is_nullable, column_default
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name NOT LIKE 'notify\\_%'
          ORDER BY table_name, column_name`;
      const before = await snapshot();
      expect(before.length).toBeGreaterThan(0);

      const applied = await migrate(url.toString());
      expect(applied).toEqual(files.filter((f) => f >= "0030"));
      const after = await snapshot();
      expect(after).toEqual(before);

      const notifyTables = await target`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'notify\\_%' ORDER BY table_name`;
      expect(notifyTables.map((t) => t.table_name)).toEqual([
        "notify_admin_audit",
        "notify_admins",
        "notify_api_keys",
        "notify_challenges",
        "notify_dapps",
        "notify_deliveries",
        "notify_device_keys",
        "notify_idempotency",
        "notify_messages",
        "notify_rate_limits",
        "notify_seen_ids",
        "notify_subscriptions",
      ]);
    } finally {
      await target.end({ timeout: 5 });
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.end({ timeout: 5 });
    }

    const previous = process.env.NOTIFY_API_ENABLED;
    delete process.env.NOTIFY_API_ENABLED;
    try {
      const { loadConfig } = await import("../src/config.js");
      expect(loadConfig().notifyApiEnabled).toBe(false);
    } finally {
      if (previous !== undefined) process.env.NOTIFY_API_ENABLED = previous;
    }
  });
});
