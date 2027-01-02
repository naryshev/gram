import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import https from "node:https";
import { isValidAppDomain } from "@gram/api-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { requestHash, verifyDomainWellKnownProof } from "../src/apps/crypto.js";
import { createDomainProofFetch, isPublicAddress } from "../src/apps/domain-fetch.js";
import { authenticateAppKey } from "../src/apps/keys-service.js";
import { AppReverifyWorker, reverifyApprovedApps } from "../src/apps/registry-service.js";
import {
  ADMIN_ACCOUNT,
  APP_ACCOUNT,
  DOMAIN,
  OTHER_ACCOUNT,
  PROOF_URL,
  adminAct,
  cleanups,
  makeWallet,
  ownerLogin,
  proofFetch,
  registerPending,
  setup,
  signWallet,
  type ProofEntry,
} from "./app-test-helpers.js";

const APP_ID = "dapp_0123456789abcdef0123456789abcdef";
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function fixture(approve = true) {
  const proofs = new Map<string, ProofEntry>();
  const ctx = await setup(proofs);
  // Let the boot-time re-verification finish before creating fixture data.
  await vi.waitFor(async () => {
    const rows = await ctx.sql`SELECT last_run_at FROM app_reverify_state WHERE name = 'daily'`;
    expect(rows[0]?.last_run_at).toBeTruthy();
  });
  const admin = await ownerLogin(ctx, ADMIN_ACCOUNT);
  const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
  const wallet = makeWallet(ctx, APP_ACCOUNT);
  const owner = await ownerLogin(ctx, APP_ACCOUNT);
  const pending = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap");
  expect(pending.status).toBe(201);
  const appId = pending.ch.appId;
  proofs.set(PROOF_URL, { status: 200, body: { appId, account: APP_ACCOUNT } });
  if (approve) {
    expect((await adminAct(ctx, admin.access, adminWallet, "approve", appId, 1)).status).toBe(200);
  }
  const auth = bearer(owner.access);

  async function revision(): Promise<number> {
    const rows = await ctx.sql`SELECT revision FROM apps WHERE app_id = ${appId}`;
    return Number(rows[0]!.revision);
  }

  async function manageChallenge(action: string, canonical: unknown) {
    const rev = await revision();
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/manage/challenge`,
      headers: auth,
      payload: { action, revision: rev, requestHash: requestHash(canonical) },
    });
    expect(res.statusCode).toBe(200);
    return { ...(res.json() as { challengeId: string; text: string }), revision: rev };
  }

  async function issueKey() {
    const ch = await manageChallenge("issue_key", ["scopes", ["context:write"]]);
    const res = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys`,
      headers: auth,
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text), scopes: ["context:write"] },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { keyId: string; apiKey: string };
  }

  async function patch(action: string, field: string, values: string[]) {
    const ch = await manageChallenge(action, [field, [...values].sort()]);
    return ctx.app.inject({
      method: "PATCH",
      url: `/v1/apps/${appId}`,
      headers: auth,
      payload: { revision: ch.revision, challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text), [field]: values },
    });
  }

  return { ctx, proofs, admin, adminWallet, wallet, owner, appId, auth, revision, manageChallenge, issueKey, patch };
}

async function expectUnauthorized(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({ status: 401, code: "APP_UNAUTHORIZED" });
}

describe("app registry authorization negative cases", () => {
  it("M14a: rejects a wrong wallet signature for owner changes and key issuance", async () => {
    const f = await fixture();
    const ch = await f.manageChallenge("update_origins", ["embedOrigins", [`https://${DOMAIN}`]]);
    const patch = await f.ctx.app.inject({
      method: "PATCH",
      url: `/v1/apps/${f.appId}`,
      headers: f.auth,
      payload: { revision: ch.revision, challengeId: ch.challengeId, walletSignature: signWallet(f.adminWallet.priv, ch.text), embedOrigins: [`https://${DOMAIN}`] },
    });
    expect(patch.statusCode).toBe(401);

    const keyCh = await f.manageChallenge("issue_key", ["scopes", ["context:write"]]);
    const key = await f.ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${f.appId}/keys`,
      headers: f.auth,
      payload: { challengeId: keyCh.challengeId, walletSignature: signWallet(f.adminWallet.priv, keyCh.text), scopes: ["context:write"] },
    });
    expect(key.statusCode).toBe(401);
    expect(await f.ctx.sql`SELECT * FROM app_api_keys`).toHaveLength(0);
    const rows = await f.ctx.sql`SELECT embed_origins, revision FROM apps WHERE app_id = ${f.appId}`;
    expect(rows[0]!.embed_origins).toEqual([]);
    expect(rows[0]!.revision).toBe(2);
  });

  it("M15: non-owner gets identical 404 on owner routes and changes nothing", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    const other = await ownerLogin(f.ctx, OTHER_ACCOUNT);
    const headers = bearer(other.access);
    const missing = await f.ctx.app.inject({ method: "GET", url: "/v1/apps/dapp_ffffffffffffffffffffffffffffffff/keys", headers });
    const base = `/v1/apps/${f.appId}`;
    const requests: Array<{ method: "GET" | "POST" | "PATCH" | "DELETE"; url: string; payload?: Record<string, unknown> }> = [
      { method: "GET", url: `${base}/keys` },
      { method: "GET", url: `${base}/audit` },
      { method: "POST", url: `${base}/manage/challenge`, payload: { action: "issue_key", revision: 2, requestHash: requestHash(["scopes", ["context:write"]]) } },
      { method: "POST", url: `${base}/keys`, payload: { challengeId: "AAAAAAAAAAAAAAAAAAAAAA", walletSignature: signWallet(f.wallet.priv, "x"), scopes: ["context:write"] } },
      { method: "PATCH", url: base, payload: { revision: 2, challengeId: "AAAAAAAAAAAAAAAAAAAAAA", walletSignature: signWallet(f.wallet.priv, "x"), embedOrigins: [] } },
      { method: "DELETE", url: `${base}/keys/${key.keyId}` },
    ];
    for (const r of requests) {
      const res = await f.ctx.app.inject({ ...r, ...(r.payload ? { payload: r.payload as never } : {}), headers } as never);
      expect(res.statusCode, `${r.method} ${r.url} ${res.body}`).toBe(404);
      expect(res.body).toBe(missing.body);
    }
    await expect(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`)).resolves.toMatchObject({ keyId: key.keyId });
  });

  it("M16: rejects an API key when its app is no longer approved", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    for (const status of ["pending", "suspended", "rejected"]) {
      await f.ctx.sql`UPDATE apps SET status = ${status} WHERE app_id = ${f.appId}`;
      await expectUnauthorized(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`, "context:write"));
    }
    await f.ctx.sql`UPDATE apps SET status = 'approved' WHERE app_id = ${f.appId}`;
    await expect(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`, "context:write")).resolves.toMatchObject({ keyId: key.keyId });
  });

  it("M17: rejects a revoked API key without relying on key rotation", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    await expect(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`, "context:write")).resolves.toMatchObject({ keyId: key.keyId });
    const del = await f.ctx.app.inject({ method: "DELETE", url: `/v1/apps/${f.appId}/keys/${key.keyId}`, headers: f.auth });
    expect(del.statusCode).toBe(204);
    await expectUnauthorized(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`, "context:write"));
    const self = await f.ctx.app.inject({ method: "DELETE", url: `/v1/apps/${f.appId}/keys/current`, headers: bearer(key.apiKey) });
    expect(self.statusCode).toBe(401);
    expect(self.json()).toMatchObject({ error: { code: "APP_UNAUTHORIZED" } });
  });

  it("M18: rejects an expired API key", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    await f.ctx.sql`UPDATE app_api_keys SET expires_at = now() - interval '1 second' WHERE key_id = ${key.keyId}`;
    await expectUnauthorized(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`, "context:write"));
  });

  it("M20: suspending an app revokes its keys, and reapproval does not restore them", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    expect((await adminAct(f.ctx, f.admin.access, f.adminWallet, "suspend", f.appId, 2)).status).toBe(200);
    const rows = await f.ctx.sql`SELECT revoked_at FROM app_api_keys WHERE key_id = ${key.keyId}`;
    expect(rows[0]!.revoked_at).toBeTruthy();
    expect((await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", f.appId, 3)).status).toBe(200);
    await expectUnauthorized(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`));
  });

  it("M21: rejects a domain proof for a different app with the same account", async () => {
    const f = await fixture(false);
    f.proofs.set(PROOF_URL, { status: 200, body: { appId: "dapp_ffffffffffffffffffffffffffffffff", account: APP_ACCOUNT } });
    const res = await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", f.appId, 1);
    expect(res.status).toBe(409);
    expect(res.res.json()).toMatchObject({ error: { message: "domain well-known proof failed" } });
    expect((await f.ctx.app.inject({ method: "GET", url: `/v1/apps/${f.appId}` })).statusCode).toBe(404);
  });

  it("M22: rejects approval after the owner account wallet key changes", async () => {
    const f = await fixture(false);
    makeWallet(f.ctx, APP_ACCOUNT);
    const res = await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", f.appId, 1);
    expect(res.status).toBe(409);
    expect(res.res.json()).toMatchObject({ error: { message: "app account wallet key no longer matches registration" } });
    expect((await f.ctx.app.inject({ method: "GET", url: `/v1/apps/${f.appId}` })).statusCode).toBe(404);
  });

  it("M24: rejects owner changes and key issuance whose values differ from the signed request", async () => {
    const f = await fixture();
    const ch = await f.manageChallenge("update_domains", ["domains", [DOMAIN]]);
    const patch = await f.ctx.app.inject({
      method: "PATCH",
      url: `/v1/apps/${f.appId}`,
      headers: f.auth,
      payload: { revision: ch.revision, challengeId: ch.challengeId, walletSignature: signWallet(f.wallet.priv, ch.text), domains: ["other.example.com"] },
    });
    expect(patch.statusCode).toBe(401);

    const keyCh = await f.manageChallenge("issue_key", ["scopes", ["usage:read"]]);
    const key = await f.ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${f.appId}/keys`,
      headers: f.auth,
      payload: { challengeId: keyCh.challengeId, walletSignature: signWallet(f.wallet.priv, keyCh.text), scopes: ["context:write"] },
    });
    expect(key.statusCode).toBe(401);
    expect(await f.ctx.sql`SELECT * FROM app_api_keys`).toHaveLength(0);
    const rows = await f.ctx.sql`SELECT domains, status FROM apps WHERE app_id = ${f.appId}`;
    expect(rows[0]).toMatchObject({ domains: [DOMAIN], status: "approved" });
  });

  it("M25: rejects an embed origin outside the app's verified domains", async () => {
    const f = await fixture();
    const res = await f.patch("update_origins", "embedOrigins", ["https://other.example.com"]);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { message: "embed origin host is not a verified domain" } });
    const rows = await f.ctx.sql`SELECT embed_origins FROM apps WHERE app_id = ${f.appId}`;
    expect(rows[0]!.embed_origins).toEqual([]);
  });
});

describe("app registry security hardening", () => {
  it("F1: rejects non-public hostnames and non-canonical IP encodings", () => {
    for (const host of [
      "localhost", "localhost.localdomain", "foo.localhost", "localhost2.example.com",
      "metadata.google.internal", "service.internal", "printer.local",
      "127.0.0.1", "0x7f.0.0.1", "0x7f.1", "0177.0.0.1", "2130706433.0x1", "example.0x7f",
    ]) {
      expect(isValidAppDomain(host), host).toBe(false);
    }
    expect(isValidAppDomain("app.saucerswap.finance")).toBe(true);
  });

  it("F1: rejects private, loopback, link-local, metadata, ULA and mapped addresses before connecting", async () => {
    const blocked = [
      "0.0.0.0", "10.0.0.1", "100.100.100.200", "127.0.0.1", "169.254.169.254", "172.16.0.1",
      "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1",
      "2002:7f00:1::1", "2001:db8::1", "0x7f.0.0.1", "2130706433", "127.1", "[::1]",
    ];
    for (const address of blocked) {
      expect(isPublicAddress(address), address).toBe(false);
      const family = address.includes(":") ? 6 : 4;
      const transport = vi.fn(async () => new Response("{}"));
      const resolve = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }, { address, family }]);
      const result = await verifyDomainWellKnownProof(DOMAIN, APP_ID, APP_ACCOUNT, createDomainProofFetch({ resolve, transport }));
      expect(result, address).toEqual({ domain: DOMAIN, ok: false, reason: "address_rejected" });
      expect(transport).not.toHaveBeenCalled();
    }
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  });

  it("F1: pins each connection to one checked address and rechecks redirects", async () => {
    const resolve = vi
      .fn<(host: string) => Promise<Array<{ address: string; family: number }>>>()
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
    const transport = vi.fn(async () => new Response(null, { status: 302, headers: { location: "/proof.json" } }));
    const result = await verifyDomainWellKnownProof(DOMAIN, APP_ID, APP_ACCOUNT, createDomainProofFetch({ resolve, transport }));
    expect(result).toEqual({ domain: DOMAIN, ok: false, reason: "address_rejected" });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]).toEqual([new URL(PROOF_URL), "93.184.216.34", expect.any(AbortSignal)]);
  });

  it("F1: HTTPS transport connects to the pinned IP with the domain as Host and SNI", async () => {
    let captured: https.RequestOptions | undefined;
    vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, cb: (res: EventEmitter) => void) => {
      captured = options;
      const req = Object.assign(new EventEmitter(), {
        end() {
          const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, destroy() {} });
          cb(res);
          res.emit("data", Buffer.from(JSON.stringify({ appId: APP_ID, account: APP_ACCOUNT })));
          res.emit("end");
        },
      });
      return req;
    }) as never);
    const fetchImpl = createDomainProofFetch({ resolve: async () => [{ address: "2606:4700:4700::1111", family: 6 }] });
    expect(await verifyDomainWellKnownProof(DOMAIN, APP_ID, APP_ACCOUNT, fetchImpl)).toEqual({ domain: DOMAIN, ok: true });
    expect(captured).toMatchObject({
      host: "2606:4700:4700::1111",
      family: 6,
      port: 443,
      servername: DOMAIN,
      headers: { host: DOMAIN },
      agent: false,
    });
  });

  it("F1: caps response bodies at 16 KiB, with or without Content-Length", async () => {
    const prefix = JSON.stringify({ appId: APP_ID, account: APP_ACCOUNT });
    const exact = prefix + " ".repeat(16 * 1024 - prefix.length);
    const run = (response: () => Response) =>
      verifyDomainWellKnownProof(
        DOMAIN,
        APP_ID,
        APP_ACCOUNT,
        createDomainProofFetch({
          resolve: async () => [{ address: "93.184.216.34", family: 4 }],
          transport: async () => response(),
        }),
      );
    expect((await run(() => new Response(exact))).ok).toBe(true);
    expect(await run(() => new Response(exact + " "))).toEqual({ domain: DOMAIN, ok: false, reason: "body_too_large" });
    expect(
      await run(() => new Response(prefix, { headers: { "content-length": String(16 * 1024 + 1) } })),
    ).toEqual({ domain: DOMAIN, ok: false, reason: "body_too_large" });

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await run(() => new Response(stream))).toEqual({ domain: DOMAIN, ok: false, reason: "body_too_large" });
    expect(cancelled).toBe(true);
  });

  it("F2: runs on boot when the persisted last run is missing or older than 24 hours", async () => {
    const f = await fixture();
    const impl = vi.fn(proofFetch(f.proofs));
    const start = async () => {
      const worker = new AppReverifyWorker(f.ctx.db, f.ctx.runtime, impl);
      worker.start();
      await worker.idle();
      await worker.close();
    };

    await f.ctx.sql`DELETE FROM app_reverify_state`;
    await start();
    expect(impl).toHaveBeenCalledTimes(1);
    const first = await f.ctx.sql`SELECT last_run_at, lease_until FROM app_reverify_state WHERE name = 'daily'`;
    expect(first[0]!.last_run_at).toBeTruthy();
    expect(first[0]!.lease_until).toBeNull();

    await start();
    expect(impl).toHaveBeenCalledTimes(1);

    await f.ctx.sql`UPDATE app_reverify_state SET last_run_at = now() - interval '25 hours'`;
    await start();
    expect(impl).toHaveBeenCalledTimes(2);
    const second = await f.ctx.sql`SELECT last_run_at FROM app_reverify_state WHERE name = 'daily'`;
    expect(Date.now() - new Date(second[0]!.last_run_at).getTime()).toBeLessThan(60_000);
  });

  it("F2: suspends after three consecutive transient failures or one definite mismatch", async () => {
    const f = await fixture();
    const key = await f.issueKey();
    const run = () => reverifyApprovedApps(f.ctx.db, f.ctx.runtime, proofFetch(f.proofs));
    const state = async () =>
      (await f.ctx.sql`SELECT status, domain_check_failures FROM apps WHERE app_id = ${f.appId}`)[0];

    f.proofs.set(PROOF_URL, { status: 503 });
    expect((await run()).suspended).toEqual([]);
    expect(await state()).toEqual({ status: "approved", domain_check_failures: 1 });
    f.proofs.set(PROOF_URL, { status: 200, body: { appId: f.appId, account: APP_ACCOUNT } });
    expect((await run()).suspended).toEqual([]);
    expect(await state()).toEqual({ status: "approved", domain_check_failures: 0 });

    const offline = (async () => {
      throw new Error("timeout");
    }) as typeof fetch;
    for (let i = 1; i <= 2; i++) {
      expect((await reverifyApprovedApps(f.ctx.db, f.ctx.runtime, offline)).suspended).toEqual([]);
      expect(await state()).toEqual({ status: "approved", domain_check_failures: i });
    }
    f.proofs.set(PROOF_URL, { status: 500 });
    expect((await run()).suspended).toEqual([f.appId]);
    expect((await state())!.status).toBe("suspended");
    await expectUnauthorized(authenticateAppKey(f.ctx.db, `Bearer ${key.apiKey}`));

    for (const [i, failure] of [
      { status: 404 },
      { status: 200, body: { appId: f.appId, account: OTHER_ACCOUNT } },
    ].entries()) {
      f.proofs.set(PROOF_URL, { status: 200, body: { appId: f.appId, account: APP_ACCOUNT } });
      const rev = await f.revision();
      expect((await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", f.appId, rev)).status, String(i)).toBe(200);
      f.proofs.set(PROOF_URL, failure);
      expect((await run()).suspended).toEqual([f.appId]);
    }
  });

  it("F4: production requires a distinct RATE_LIMIT_IP_SECRET", () => {
    const jwt = "production-secret-value-32bytes!!";
    const env = {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://gram:gram@127.0.0.1:5432/gram",
      JWT_SECRET: jwt,
      S3_ENDPOINT: "https://s3.example",
      S3_BUCKET: "gram-prod",
      S3_ACCESS_KEY: "prod-access",
      S3_SECRET_KEY: "prod-secret-value",
      MESSAGING_APPS_ENABLED: "true",
    };
    expect(() => loadConfig(env)).toThrow(/RATE_LIMIT_IP_SECRET is required/);
    expect(() => loadConfig({ ...env, RATE_LIMIT_IP_SECRET: "  " })).toThrow(/RATE_LIMIT_IP_SECRET is required/);
    expect(() => loadConfig({ ...env, RATE_LIMIT_IP_SECRET: jwt })).toThrow(/RATE_LIMIT_IP_SECRET must differ/);
    expect(loadConfig({ ...env, RATE_LIMIT_IP_SECRET: "separate-ip-secret-value-32bytes!!" }).rateLimitIpSecret).toBe(
      "separate-ip-secret-value-32bytes!!",
    );
    expect(loadConfig({ NODE_ENV: "test" }).rateLimitIpSecret).toBeTruthy();
  });

  it("F5: approval requires a non-empty capabilities list bound to the admin signature", async () => {
    const f = await fixture(false);
    const headers = bearer(f.admin.access);
    for (const extra of [{}, { capabilities: [] }]) {
      const ch = await f.ctx.app.inject({
        method: "POST",
        url: "/v1/admin/apps/challenge",
        headers,
        payload: { action: "approve", appId: f.appId, revision: 1, ...extra },
      });
      expect(ch.statusCode).toBe(400);
    }
    const chRes = await f.ctx.app.inject({
      method: "POST",
      url: "/v1/admin/apps/challenge",
      headers,
      payload: { action: "approve", appId: f.appId, revision: 1, capabilities: ["webhooks", "context"] },
    });
    expect(chRes.statusCode).toBe(200);
    const ch = chRes.json() as { challengeId: string; text: string };
    expect((JSON.parse(ch.text) as string[])[6]).toBe("context,webhooks");
    const approve = (extra: Record<string, unknown>) =>
      f.ctx.app.inject({
        method: "POST",
        url: `/v1/admin/apps/${f.appId}/approve`,
        headers,
        payload: { revision: 1, challengeId: ch.challengeId, walletSignature: signWallet(f.adminWallet.priv, ch.text), ...extra },
      });
    expect((await approve({})).statusCode).toBe(400);
    expect((await approve({ capabilities: [] })).statusCode).toBe(400);
    expect((await approve({ capabilities: ["business"] })).statusCode).toBe(401);
    const ok = await approve({ capabilities: ["context", "webhooks"] });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ capabilities: ["context", "webhooks"] });
    const pub = await f.ctx.app.inject({ method: "GET", url: `/v1/apps/${f.appId}` });
    expect(pub.json()).toMatchObject({ capabilities: ["context", "webhooks"], approval: { capabilities: ["context", "webhooks"] } });

    const bad = await f.ctx.app.inject({
      method: "POST",
      url: "/v1/admin/apps/challenge",
      headers,
      payload: { action: "suspend", appId: f.appId, revision: 2, capabilities: ["context"] },
    });
    expect(bad.statusCode).toBe(400);
    const suspended = await adminAct(f.ctx, f.admin.access, f.adminWallet, "suspend", f.appId, 2);
    expect(suspended.status).toBe(200);
    expect((JSON.parse(suspended.ch.text) as string[])[6]).toBe("");
  });

  it("F6: approved domains and embed origins are unique across approved apps", async () => {
    const f = await fixture();
    expect((await f.patch("update_origins", "embedOrigins", [`https://${DOMAIN}`])).statusCode).toBe(200);
    const first = await f.ctx.sql`SELECT embed_origins FROM apps WHERE app_id = ${f.appId}`;
    expect(first[0]!.embed_origins).toEqual([`https://${DOMAIN}`]);

    const otherWallet = makeWallet(f.ctx, OTHER_ACCOUNT);
    const second = await registerPending(f.ctx, OTHER_ACCOUNT, otherWallet, "Bonzo Finance");
    expect(second.status).toBe(201);
    f.proofs.set(PROOF_URL, { status: 200, body: { appId: second.ch.appId, account: OTHER_ACCOUNT } });
    const conflict = await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", second.ch.appId, 1);
    expect(conflict.status).toBe(409);
    expect(conflict.res.json()).toMatchObject({ error: { message: "domain or embed origin is already claimed by another approved app" } });

    await expect(
      Promise.resolve(
        f.ctx.sql`INSERT INTO app_approved_embed_origins (app_id, origin) VALUES (${second.ch.appId}, ${"https://" + DOMAIN})`,
      ),
    ).rejects.toMatchObject({ code: "23505", constraint_name: "app_approved_embed_origins_active_uidx" });

    expect((await adminAct(f.ctx, f.admin.access, f.adminWallet, "suspend", f.appId, await f.revision())).status).toBe(200);
    const approved = await adminAct(f.ctx, f.admin.access, f.adminWallet, "approve", second.ch.appId, 1);
    expect(approved.status).toBe(200);
    const claims = await f.ctx.sql`SELECT app_id, domain FROM app_approved_domains`;
    expect([...claims]).toEqual([{ app_id: second.ch.appId, domain: DOMAIN }]);
  });

  it("F7/F8: migration 0030 can be replayed and audit tables reject mutation and TRUNCATE", async () => {
    const f = await fixture();
    const migration = await readFile(new URL("../migrations/0030_app_registry.sql", import.meta.url), "utf8");
    await f.ctx.sql.begin(async (tx) => {
      await tx.unsafe(migration);
    });
    for (const table of ["app_audit", "app_admin_audit"]) {
      await expect(Promise.resolve(f.ctx.sql.unsafe(`TRUNCATE TABLE ${table}`))).rejects.toThrow(/append-only/);
      await expect(Promise.resolve(f.ctx.sql.unsafe(`DELETE FROM ${table}`))).rejects.toThrow(/append-only/);
      await expect(Promise.resolve(f.ctx.sql.unsafe(`UPDATE ${table} SET revision = revision + 1`))).rejects.toThrow(/append-only/);
      const rows = await f.ctx.sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0]!.n).toBeGreaterThan(0);
    }
  });
});
