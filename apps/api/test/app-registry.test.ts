import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAppAdminText,
  buildAppManageText,
  buildAppRegistrationText,
  buildAppRevokeAllText,
  requestHash,
} from "../src/apps/crypto.js";
import { reverifyApprovedApps } from "../src/apps/registry-service.js";
import { type ProofEntry, ADMIN_ACCOUNT, APP_ACCOUNT, OTHER_ACCOUNT, DOMAIN, PROOF_URL, NOT_FOUND, signWallet, makeWallet, proofFetch, setup, cleanups, registerPending, adminAct, ownerLogin } from "./app-test-helpers.js";

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/app-signed-texts.json", import.meta.url), "utf8"),
) as {
  domain: string;
  registration: { input: { appId: string; account: string; name: string; domains: string[]; nonce: string; expiresAt: string }; text: string };
  admin: Array<{ input: { action: "approve" | "reject" | "suspend"; appId: string; revision: number; capabilities: string[]; nonce: string; expiresAt: string }; text: string }>;
  manage: { input: { appId: string; action: string; revision: number; scopes: string[]; nonce: string; expiresAt: string }; requestHash: string; text: string };
  revokeAll: { input: { appId: string; ownerAccount: string; nonce: string; expiresAt: string }; text: string };
};

describe("A3 app signed text golden vectors", () => {
  it("registration text matches the vector byte for byte", () => {
    expect(buildAppRegistrationText({ domain: vectors.domain, ...vectors.registration.input })).toBe(vectors.registration.text);
  });
  it("admin texts match the vectors byte for byte", () => {
    for (const v of vectors.admin) {
      expect(buildAppAdminText({ domain: vectors.domain, ...v.input })).toBe(v.text);
    }
  });
  it("manage text and issue_key requestHash match the vector", () => {
    const hash = requestHash(["scopes", [...vectors.manage.input.scopes].sort()]);
    expect(hash).toBe(vectors.manage.requestHash);
    expect(
      buildAppManageText({
        domain: vectors.domain,
        appId: vectors.manage.input.appId,
        action: vectors.manage.input.action,
        revision: vectors.manage.input.revision,
        requestHash: hash,
        nonce: vectors.manage.input.nonce,
        expiresAt: vectors.manage.input.expiresAt,
      }),
    ).toBe(vectors.manage.text);
  });
  it("revoke-all text matches the vector byte for byte", () => {
    expect(buildAppRevokeAllText({ domain: vectors.domain, ...vectors.revokeAll.input })).toBe(vectors.revokeAll.text);
  });
});

describe("Messaging PR1: app registry, admin, audit, keys", () => {
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("BE flag off: registry routes are unregistered and return the identical 404; capabilities reports false", async () => {
    const ctx = await setup(new Map(), false);
    const cap = await ctx.app.inject({ method: "GET", url: "/v1/capabilities" });
    expect(cap.json()).toEqual({ messagingApps: false });
    const missing = await ctx.app.inject({ method: "GET", url: "/v1/does-not-exist" });
    for (const [method, url] of [
      ["POST", "/v1/apps/registry/challenge"],
      ["POST", "/v1/apps"],
      ["GET", "/v1/apps/dapp_0123456789abcdef0123456789abcdef"],
      ["GET", "/v1/admin/apps/audit"],
      ["POST", "/v1/notify/registry/challenge"],
    ] as const) {
      const res = await ctx.app.inject({ method, url, payload: {} });
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).toBe(missing.body);
    }
  });

  it("BE-1 names, domains, proof, approval proof, re-verify and new id after suspend", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    expect((await ctx.app.inject({ method: "GET", url: "/v1/capabilities" })).json()).toEqual({ messagingApps: true });
    const admin = await ownerLogin(ctx, ADMIN_ACCOUNT);
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, APP_ACCOUNT);

    for (const name of ["Gram", "gr4m support", "hedera"]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/apps/registry/challenge",
        payload: { account: APP_ACCOUNT, name, domains: [DOMAIN] },
      });
      expect(res.statusCode, name).toBe(409);
    }
    for (const domains of [["127.0.0.1"], ["Example.com"], ["example.com:443"], ["example.com/path"], ["*.example.com"], ["example.com."], ["a.com", "a.com"]]) {
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/apps/registry/challenge",
        payload: { account: APP_ACCOUNT, name: "SaucerSwap", domains },
      });
      expect(res.statusCode, domains.join(",")).toBe(400);
    }

    const pending = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap");
    expect(pending.status).toBe(201);
    expect(pending.ch.appId).toMatch(/^dapp_[0-9a-f]{32}$/);
    expect(pending.ch.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(pending.ch.text.startsWith("gram: register app v1\nserver: ")).toBe(true);
    expect(pending.ch.text).not.toContain("signing-key");

    const hidden = await ctx.app.inject({ method: "GET", url: `/v1/apps/${pending.ch.appId}` });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.body).toBe(NOT_FOUND);

    const noProof = await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 1);
    expect(noProof.status).toBe(409);

    proofs.set(PROOF_URL, { status: 302, location: "https://evil.example/.well-known/gram-app.json" });
    expect((await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 1)).status).toBe(409);

    proofs.set(PROOF_URL, { status: 200, body: { appId: pending.ch.appId, account: APP_ACCOUNT } });
    const approved = await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 1, { auditNote: "ok" });
    expect(approved.status).toBe(200);

    const pub = await ctx.app.inject({ method: "GET", url: `/v1/apps/${pending.ch.appId}` });
    expect(pub.statusCode).toBe(200);
    const body = pub.json() as { status: string; approval: { adminAccount: string; text: string; revision: number; capabilities: string[] }; senderClass?: unknown };
    expect(body.status).toBe("approved");
    expect(body.senderClass).toBeUndefined();
    expect(body.approval.adminAccount).toBe(ADMIN_ACCOUNT);
    expect(body.approval.revision).toBe(1);
    expect(body.approval.text).toBe(approved.ch.text);
    expect(JSON.parse(body.approval.text)[0]).toBe("gram/app/admin/v1");

    const lookalike = await ctx.app.inject({
      method: "POST",
      url: "/v1/apps/registry/challenge",
      payload: { account: OTHER_ACCOUNT, name: "SaucerSwan", domains: [DOMAIN] },
    });
    expect(lookalike.statusCode).toBe(409);

    proofs.delete(PROOF_URL);
    const result = await reverifyApprovedApps(ctx.db, ctx.runtime, proofFetch(proofs));
    expect(result.suspended).toEqual([pending.ch.appId]);
    const gone = await ctx.app.inject({ method: "GET", url: `/v1/apps/${pending.ch.appId}` });
    expect(gone.statusCode).toBe(404);

    const again = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap Two");
    expect(again.status).toBe(201);
    expect(again.ch.appId).not.toBe(pending.ch.appId);
  });

  it("BE-3/BE-4 admin wallet signature is required, single-use, action-bound and revision-checked; non-admins get identical 404", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const admin = await ownerLogin(ctx, ADMIN_ACCOUNT);
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const other = await ownerLogin(ctx, OTHER_ACCOUNT);
    const wallet = makeWallet(ctx, APP_ACCOUNT);
    const pending = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap");
    expect(pending.status).toBe(201);
    proofs.set(PROOF_URL, { status: 200, body: { appId: pending.ch.appId, account: APP_ACCOUNT } });

    const missing = await ctx.app.inject({ method: "GET", url: "/v1/apps/dapp_ffffffffffffffffffffffffffffffff" });
    const nonAdmin = await ctx.app.inject({ method: "GET", url: "/v1/admin/apps", headers: { authorization: `Bearer ${other.access}` } });
    const anon = await ctx.app.inject({ method: "GET", url: "/v1/admin/apps/audit" });
    expect(nonAdmin.statusCode).toBe(404);
    expect(nonAdmin.body).toBe(missing.body);
    expect(anon.body).toBe(missing.body);

    const jwtOnly = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/apps/${pending.ch.appId}/approve`,
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  revision: 1 },
    });
    expect(jwtOnly.statusCode).toBe(400);

    const stale = await ctx.app.inject({
      method: "POST",
      url: "/v1/admin/apps/challenge",
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  action: "approve", appId: pending.ch.appId, revision: 7 },
    });
    expect(stale.statusCode).toBe(409);

    const rejectChallenge = await ctx.app.inject({
      method: "POST",
      url: "/v1/admin/apps/challenge",
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { action: "reject", appId: pending.ch.appId, revision: 1 },
    });
    const rc = rejectChallenge.json() as { challengeId: string; text: string };
    const wrongAction = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/apps/${pending.ch.appId}/approve`,
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  revision: 1, challengeId: rc.challengeId, walletSignature: signWallet(adminWallet.priv, rc.text) },
    });
    expect(wrongAction.statusCode).toBe(401);

    const chRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/admin/apps/challenge",
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  action: "approve", appId: pending.ch.appId, revision: 1 },
    });
    const ch = chRes.json() as { challengeId: string; text: string };
    const wrongWallet = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/apps/${pending.ch.appId}/approve`,
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  revision: 1, challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text) },
    });
    expect(wrongWallet.statusCode).toBe(401);

    const ok = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/apps/${pending.ch.appId}/approve`,
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  revision: 1, challengeId: ch.challengeId, walletSignature: signWallet(adminWallet.priv, ch.text) },
    });
    expect(ok.statusCode).toBe(200);
    const replay = await ctx.app.inject({
      method: "POST",
      url: `/v1/admin/apps/${pending.ch.appId}/approve`,
      headers: { authorization: `Bearer ${admin.access}` },
      payload: { capabilities: ["context"],  revision: 1, challengeId: ch.challengeId, walletSignature: signWallet(adminWallet.priv, ch.text) },
    });
    expect(replay.statusCode).toBe(401);
  });

  it("admin audit list: newest first, cursor pagination, limit <= 100, no senderClass", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const admin = await ownerLogin(ctx, ADMIN_ACCOUNT);
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, APP_ACCOUNT);
    const pending = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap");
    proofs.set(PROOF_URL, { status: 200, body: { appId: pending.ch.appId, account: APP_ACCOUNT } });
    expect((await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 1, { auditNote: "ok" })).status).toBe(200);
    expect((await adminAct(ctx, admin.access, adminWallet, "suspend", pending.ch.appId, 2)).status).toBe(200);
    expect((await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 3)).status).toBe(200);

    const auth = { authorization: `Bearer ${admin.access}` };
    const all = await ctx.app.inject({ method: "GET", url: "/v1/admin/apps/audit", headers: auth });
    expect(all.statusCode).toBe(200);
    const body = all.json() as { entries: Array<Record<string, unknown>>; nextCursor: string | null };
    expect(body.entries.map((e) => e.action)).toEqual(["reapprove", "suspend", "approve"]);
    const approveEntry = body.entries[2]!;
    expect(approveEntry.appId).toBe(pending.ch.appId);
    expect(approveEntry.auditNote).toBe("ok");
    expect(approveEntry.senderClass).toBeUndefined();
    expect(approveEntry.domainProof).toBeTruthy();
    expect(approveEntry.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    const p1 = await ctx.app.inject({ method: "GET", url: "/v1/admin/apps/audit?limit=2", headers: auth });
    const b1 = p1.json() as { entries: Array<{ id: number }>; nextCursor: string | null };
    expect(b1.entries).toHaveLength(2);
    expect(b1.nextCursor).toBeTruthy();
    const p2 = await ctx.app.inject({
      method: "GET",
      url: `/v1/admin/apps/audit?limit=2&cursor=${encodeURIComponent(b1.nextCursor!)}`,
      headers: auth,
    });
    const b2 = p2.json() as { entries: Array<{ id: number }>; nextCursor: string | null };
    expect(b2.entries).toHaveLength(1);
    expect(b2.nextCursor).toBeNull();
    expect((await ctx.app.inject({ method: "GET", url: "/v1/admin/apps/audit?limit=101", headers: auth })).statusCode).toBe(400);
  });

  it("BE-5/BE-9 scoped keys: owner wallet issue, cap 5, hash only, single delete audited, wallet revoke-all, rotate", async () => {
    const proofs = new Map<string, ProofEntry>();
    const ctx = await setup(proofs);
    const admin = await ownerLogin(ctx, ADMIN_ACCOUNT);
    const adminWallet = makeWallet(ctx, ADMIN_ACCOUNT);
    const wallet = makeWallet(ctx, APP_ACCOUNT);
    const owner = await ownerLogin(ctx, APP_ACCOUNT);
    const pending = await registerPending(ctx, APP_ACCOUNT, wallet, "SaucerSwap");
    proofs.set(PROOF_URL, { status: 200, body: { appId: pending.ch.appId, account: APP_ACCOUNT } });
    expect((await adminAct(ctx, admin.access, adminWallet, "approve", pending.ch.appId, 1)).status).toBe(200);
    const appId = pending.ch.appId;
    const auth = { authorization: `Bearer ${owner.access}` };

    async function issue(scopes: string[]) {
      const hash = requestHash(["scopes", [...scopes].sort()]);
      const chRes = await ctx.app.inject({
        method: "POST",
        url: `/v1/apps/${appId}/manage/challenge`,
        headers: auth,
        payload: { action: "issue_key", revision: 2, requestHash: hash },
      });
      expect(chRes.statusCode).toBe(200);
      const ch = chRes.json() as { challengeId: string; text: string };
      expect(JSON.parse(ch.text)[0]).toBe("gram/app/manage/v1");
      return ctx.app.inject({
        method: "POST",
        url: `/v1/apps/${appId}/keys`,
        headers: auth,
        payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text), scopes },
      });
    }

    const issued: string[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await issue(["context:write"]);
      expect(res.statusCode).toBe(201);
      const body = res.json() as { apiKey: string; keyId: string; scopes: string[] };
      expect(body.apiKey).toMatch(/^gnk_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
      issued.push(body.keyId);
    }
    expect((await issue(["usage:read"])).statusCode).toBe(409);

    const stored = await ctx.sql`SELECT key_hash FROM app_api_keys`;
    expect(stored).toHaveLength(5);
    for (const row of stored) expect(String(row.key_hash)).toMatch(/^[0-9a-f]{64}$/);

    const del = await ctx.app.inject({ method: "DELETE", url: `/v1/apps/${appId}/keys/${issued[0]}`, headers: auth });
    expect(del.statusCode).toBe(204);
    const ownerAudit = await ctx.app.inject({ method: "GET", url: `/v1/apps/${appId}/audit`, headers: auth });
    expect(ownerAudit.statusCode).toBe(200);
    expect((ownerAudit.json() as { entries: Array<{ action: string }> }).entries.some((e) => e.action === "revoke_key")).toBe(true);

    const listed = await ctx.app.inject({ method: "GET", url: `/v1/apps/${appId}/keys`, headers: auth });
    const keys = (listed.json() as { keys: Array<{ keyId: string; revokedAt: string | null; lastUsedAt: string | null }> }).keys;
    expect(keys.find((k) => k.keyId === issued[0])?.revokedAt).toBeTruthy();

    const sixth = await issue(["webhooks:read"]);
    expect(sixth.statusCode).toBe(201);
    const sixthKey = (sixth.json() as { apiKey: string }).apiKey;

    const rotated = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys/current/rotate`,
      headers: { authorization: `Bearer ${sixthKey}` },
      payload: {},
    });
    expect(rotated.statusCode).toBe(201);
    const oldRejected = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys/current/rotate`,
      headers: { authorization: `Bearer ${sixthKey}` },
      payload: {},
    });
    expect(oldRejected.statusCode).toBe(401);

    const ra = await ctx.app.inject({ method: "POST", url: `/v1/apps/${appId}/keys/revoke-all/challenge`, payload: {} });
    expect(ra.statusCode).toBe(200);
    const rach = ra.json() as { challengeId: string; text: string };
    expect(JSON.parse(rach.text)[0]).toBe("gram/app/keys/revoke-all/v1");
    const bad = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys/revoke-all`,
      payload: { challengeId: rach.challengeId, walletSignature: signWallet(adminWallet.priv, rach.text) },
    });
    expect(bad.statusCode).toBe(401);
    const revoked = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys/revoke-all`,
      payload: { challengeId: rach.challengeId, walletSignature: signWallet(wallet.priv, rach.text) },
    });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { revoked: number }).revoked).toBeGreaterThan(0);
    const replay = await ctx.app.inject({
      method: "POST",
      url: `/v1/apps/${appId}/keys/revoke-all`,
      payload: { challengeId: rach.challengeId, walletSignature: signWallet(wallet.priv, rach.text) },
    });
    expect(replay.statusCode).toBe(401);
  });

  it("BE-18 migration 0030 creates app tables and the flag defaults off", async () => {
    const ctx = await setup(new Map(), false);
    const rows = await ctx.sql`SELECT id FROM schema_migrations WHERE id = '0030_app_registry.sql'`;
    expect(rows).toHaveLength(1);
    const tables = await ctx.sql`SELECT tablename FROM pg_tables WHERE tablename IN ('apps','app_challenges','app_api_keys','app_admin_audit','app_audit','app_rate_limits')`;
    expect(tables).toHaveLength(6);
    expect(ctx.config.messagingAppsEnabled).toBe(false);
  });

  it("registration challenge replay and wrong wallet fail; public IP buckets are stored hashed", async () => {
    const ctx = await setup(new Map());
    const wallet = makeWallet(ctx, APP_ACCOUNT);
    const other = makeWallet(ctx, OTHER_ACCOUNT);
    const chRes = await ctx.app.inject({
      method: "POST",
      url: "/v1/apps/registry/challenge",
      payload: { account: APP_ACCOUNT, name: "SaucerSwap", domains: [DOMAIN] },
    });
    const ch = chRes.json() as { challengeId: string; text: string };
    const wrong = await ctx.app.inject({
      method: "POST",
      url: "/v1/apps",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(other.priv, ch.text) },
    });
    expect(wrong.statusCode).toBe(401);
    const ok = await ctx.app.inject({
      method: "POST",
      url: "/v1/apps",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text) },
    });
    expect(ok.statusCode).toBe(201);
    const replay = await ctx.app.inject({
      method: "POST",
      url: "/v1/apps",
      payload: { challengeId: ch.challengeId, walletSignature: signWallet(wallet.priv, ch.text) },
    });
    expect(replay.statusCode).toBe(401);

    const buckets = await ctx.sql`SELECT bucket_key FROM app_rate_limits`;
    expect(buckets.length).toBeGreaterThan(0);
    for (const row of buckets) {
      expect(String(row.bucket_key)).not.toContain("127.0.0.1");
      expect(String(row.bucket_key)).toMatch(/^msg:/);
    }
  });
});
