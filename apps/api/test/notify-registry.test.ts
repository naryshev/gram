import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeBase64Url } from "@gram/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { buildDappRegistrationKeyProof } from "../src/notify/crypto.js";
import { reverifyApprovedDapps } from "../src/notify/registry-service.js";
import { generateDevice, issueAccess, setupApi } from "./helpers.js";

const ADMIN_ACCOUNT = "0.0.9690555";
const DAPP_ACCOUNT = "0.0.5001";
const OTHER_ACCOUNT = "0.0.5002";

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
  const pub = ed25519.getPublicKey(privKey);
  const sig = ed25519.sign(hederaPrefixed(text), privKey);
  return encodeSigMap(pub, sig);
}

function makeWallet(ctx: Awaited<ReturnType<typeof setupApi>>, account: string) {
  const { secretKey, publicKey } = ed25519.keygen();
  ctx.fakeRelay.setAccountKey(account, {
    type: "ED25519",
    keyHex: Buffer.from(publicKey).toString("hex"),
  });
  return { priv: secretKey, pub: publicKey };
}

describe("Notifications API PR 1: flag, registry, admin & audit (B1–B6, B10, B18, B24, B25)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("B24/B25: flag off hides routes, omits OpenAPI, exposes capabilities=false, and returns identical 404", async () => {
    const offCtx = await setupApi({ notifyApiEnabled: false });
    cleanups.push(async () => {
      await offCtx.app.close();
      await offCtx.sql.end();
    });

    const cap = await offCtx.app.inject({ method: "GET", url: "/v1/capabilities" });
    expect(cap.statusCode).toBe(200);
    expect(cap.json()).toEqual({ notifyApi: false });

    const r1 = await offCtx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: { bad: true },
    });
    const r2 = await offCtx.app.inject({
      method: "GET",
      url: "/v1/admin/notify/dapps",
    });
    expect(r1.statusCode).toBe(404);
    expect(r2.statusCode).toBe(404);
    expect(r1.body).toBe(r2.body);
    expect(r1.json()).toEqual({ error: { code: "NOT_FOUND", message: "not found" } });

    const oapi = await offCtx.app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(oapi.statusCode).toBe(200);
    expect(oapi.body).not.toContain("/v1/notify");
    expect(oapi.body).not.toContain("/v1/admin/notify");
  });

  it("B1/B2/B10: rejects reserved/confusable names, bad domains, and small-order signing keys", async () => {
    const ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const cap = await ctx.app.inject({ method: "GET", url: "/v1/capabilities" });
    expect(cap.json()).toEqual({ notifyApi: true });

    const signPub = encodeBase64Url(ed25519.keygen().publicKey);

    for (const badName of ["Hash Pack", "HashPacK", "Grarn", "Hedera Support", "0fficial"]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/registry/challenge",
        payload: {
          account: DAPP_ACCOUNT,
          name: badName,
          domains: ["saucerswap.finance"],
          signingPublicKey: signPub,
        },
      });
      expect(res.statusCode).toBe(409);
    }

    for (const badDomain of ["1.2.3.4", "example.com:8443", "*.example.com", "example.com."]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/notify/registry/challenge",
        payload: {
          account: DAPP_ACCOUNT,
          name: "SaucerSwap",
          domains: [badDomain],
          signingPublicKey: signPub,
        },
      });
      expect(res.statusCode).toBe(400);
    }

    const smallOrder = encodeBase64Url(
      Buffer.from("0100000000000000000000000000000000000000000000000000000000000000", "hex"),
    );
    const badKey = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "SaucerSwap",
        domains: ["saucerswap.finance"],
        signingPublicKey: smallOrder,
      },
    });
    expect(badKey.statusCode).toBe(400);
  });

  it("B2–B6, B18, B24: register, well-known proof, admin wallet sig, audit, re-verify auto-suspend, re-register new dappId", async () => {
    const wellKnownMap = new Map<string, { status: number; body?: unknown; location?: string }>();
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const entry = wellKnownMap.get(url);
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

    const ctx = await setupApi({
      notifyApiEnabled: true,
      notifyAdminAccounts: [ADMIN_ACCOUNT],
      domainProofFetch: mockFetch,
    });
    cleanups.push(async () => {
      await ctx.app.close();
      await ctx.sql.end();
    });

    const adminLogin = await issueAccess(ctx, ADMIN_ACCOUNT, generateDevice());
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const otherLogin = await issueAccess(ctx, OTHER_ACCOUNT, generateDevice());
    const dappWallet = makeWallet(ctx, DAPP_ACCOUNT);

    const signKp = ed25519.keygen();
    const signPubB64 = encodeBase64Url(signKp.publicKey);

    // Non-admin gets identical 404 on admin routes
    const nonAdminRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/admin/notify/dapps",
      headers: { authorization: `Bearer ${otherLogin.access}` },
    });
    const missingPubRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/notify/dapps/dapp_00000000000000000000000000000000",
    });
    expect(nonAdminRes.statusCode).toBe(404);
    expect(nonAdminRes.body).toBe(missingPubRes.body);

    // 1. Register SaucerSwap
    const chRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "SaucerSwap",
        domains: ["app.saucerswap.finance"],
        signingPublicKey: signPubB64,
      },
    });
    expect(chRes.statusCode).toBe(200);
    const ch = chRes.json() as { challengeId: string; dappId: string; text: string };

    const regPayload = {
      challengeId: ch.challengeId,
      walletSignature: signWallet(dappWallet.priv, ch.text),
      signingKeySignature: encodeBase64Url(
        ed25519.sign(buildDappRegistrationKeyProof(ch.text), signKp.secretKey),
      ),
    };
    const regRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/dapps",
      payload: regPayload,
    });
    expect(regRes.statusCode).toBe(201);
    const dapp1 = regRes.json() as { dappId: string; status: string; revision: number; senderClass: string };
    expect(dapp1.status).toBe("pending");
    expect(dapp1.senderClass).toBe("standard");

    // Reusing registration challenge fails (B10)
    const replayReg = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/dapps",
      payload: regPayload,
    });
    expect(replayReg.statusCode).toBe(401);

    // Pending dApp is identical 404 on public read
    const pubPending = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/dapps/${dapp1.dappId}`,
    });
    expect(pubPending.statusCode).toBe(404);
    expect(pubPending.body).toBe(missingPubRes.body);

    // 2. Admin challenge + approve fails when well-known proof missing or off-host redirect (B2)
    const adminCh1 = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/admin/notify/challenge",
        headers: { authorization: `Bearer ${adminLogin.access}` },
        payload: { action: "approve", dappId: dapp1.dappId, revision: 1 },
      })
    ).json() as { challengeId: string; text: string };

    const approveMissing = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dapp1.dappId}/approve`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 1,
        challengeId: adminCh1.challengeId,
        walletSignature: signWallet(adminWallet.priv, adminCh1.text),
      },
    });
    expect(approveMissing.statusCode).toBe(409);

    wellKnownMap.set("https://app.saucerswap.finance/.well-known/gram-notify.json", {
      status: 302,
      location: "https://evil.example/.well-known/gram-notify.json",
    });
    const approveRedirect = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dapp1.dappId}/approve`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 1,
        challengeId: adminCh1.challengeId,
        walletSignature: signWallet(adminWallet.priv, adminCh1.text),
      },
    });
    expect(approveRedirect.statusCode).toBe(409);

    // Valid well-known proof + valid admin wallet sig approves with senderClass="official"
    wellKnownMap.set("https://app.saucerswap.finance/.well-known/gram-notify.json", {
      status: 200,
      body: { dappId: dapp1.dappId, account: DAPP_ACCOUNT },
    });
    const approveOk = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dapp1.dappId}/approve`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 1,
        challengeId: adminCh1.challengeId,
        walletSignature: signWallet(adminWallet.priv, adminCh1.text),
        senderClass: "official",
        auditNote: "verified",
      },
    });
    expect(approveOk.statusCode).toBe(200);
    expect(approveOk.json().status).toBe("approved");
    expect(approveOk.json().revision).toBe(2);
    expect(approveOk.json().senderClass).toBe("official");

    // Replayed admin signature fails (B5)
    const replayApprove = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/notify/dapps/${dapp1.dappId}/approve`,
      headers: { authorization: `Bearer ${adminLogin.access}` },
      payload: {
        revision: 1,
        challengeId: adminCh1.challengeId,
        walletSignature: signWallet(adminWallet.priv, adminCh1.text),
      },
    });
    expect(replayApprove.statusCode).toBe(409);

    // Public read now returns approved dApp
    const pubApproved = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/dapps/${dapp1.dappId}`,
    });
    expect(pubApproved.statusCode).toBe(200);
    expect(pubApproved.json().senderClass).toBe("official");

    // 3. B3: Remove well-known file -> daily re-verification auto-suspends dApp & audits
    wellKnownMap.delete("https://app.saucerswap.finance/.well-known/gram-notify.json");
    const recheck = await reverifyApprovedDapps(ctx.db, ctx.runtime, mockFetch);
    expect(recheck.suspended).toEqual([dapp1.dappId]);

    const pubAfterSuspend = await ctx.app.inject({
      method: "GET",
      url: `/v1/notify/dapps/${dapp1.dappId}`,
    });
    expect(pubAfterSuspend.statusCode).toBe(404);

    // 4. B4: Re-registering after suspend issues a brand-new dappId
    const ch2Res = await ctx.app.inject({
      method: "POST",
      url: "/v1/notify/registry/challenge",
      payload: {
        account: DAPP_ACCOUNT,
        name: "SaucerSwap",
        domains: ["app.saucerswap.finance"],
        signingPublicKey: signPubB64,
      },
    });
    expect(ch2Res.statusCode).toBe(200);
    expect(ch2Res.json().dappId).not.toBe(dapp1.dappId);

    // 5. B6: Audit log has exact append-only entries (approve + auto_suspend)
    const auditRes = await ctx.app.inject({
      method: "GET",
      url: "/v1/admin/notify/audit",
      headers: { authorization: `Bearer ${adminLogin.access}` },
    });
    expect(auditRes.statusCode).toBe(200);
    const actions = (auditRes.json().entries as { action: string }[]).map((e) => e.action);
    expect(actions).toEqual(["auto_suspend", "approve"]);
  });
});
