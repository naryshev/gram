import {
  EnvelopeKind,
  buildRevocationText,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateAccountKey,
  generateDevice,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

describe("device lifecycle: revoke-self, wallet KEY_REVOKE, cap race & atomic replace", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    ctx = await setupApi();
  });

  afterAll(async () => {
    await ctx?.app.close();
    await ctx?.sql.end({ timeout: 5 });
  });

  function api() {
    if (!ctx) throw new Error("api not started");
    return ctx;
  }

  let seq = 1;
  function uniqueAccount() {
    return `0.0.${Date.now()}${seq++}`;
  }

  async function prepareOnly(
    account: string,
    installationId?: string,
  ) {
    const device = generateDevice();
    const headers: Record<string, string> = {};
    if (installationId) headers["x-gram-installation-id"] = installationId;
    const prepared = await api().app.inject({
      remoteAddress: `10.0.${Math.floor(seq / 200) % 250}.${(seq++ % 200) + 1}`,
      method: "POST",
      url: "/v1/devices/prepare",
      headers,
      payload: { account, devicePk: device.devicePk },
    });
    return { device, prepared, headers };
  }

  async function linkDevice(
    account: string,
    wallet: ReturnType<typeof generateAccountKey>,
    installationId?: string,
    replaceRevokeEnvelope?: string,
  ) {
    const { device, prepared, headers } = await prepareOnly(account, installationId);
    if (prepared.statusCode !== 200) return { device, prepared, registered: null, access: "" };
    const prep = prepared.json() as { template: string; dirTopic: string };
    const registered = await api().app.inject({
      remoteAddress: `10.1.${Math.floor(seq / 200) % 250}.${(seq++ % 200) + 1}`,
      method: "POST",
      url: "/v1/devices/register",
      headers,
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
        ...(replaceRevokeEnvelope ? { replaceRevokeEnvelope } : {}),
      },
    });
    if (registered.statusCode !== 200) return { device, prepared, registered, access: "", dirTopic: prep.dirTopic };
    const ch = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = ch.json() as { nonce: string; text: string };
    const tok = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    const { access } = tok.json() as { access: string };
    return { device, prepared, registered, access, dirTopic: prep.dirTopic };
  }

  function makeDeviceRevokeEnvelope(
    account: string,
    target: ReturnType<typeof generateDevice>,
    signer: ReturnType<typeof generateDevice>,
    dirTopic: string,
  ): string {
    const text = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: target.deviceId,
      deviceSigningKeyHex: Buffer.from(target.publicKey).toString("hex"),
      dirTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "cd".repeat(16),
    });
    const sig = ed25519.sign(deviceRevokeSigningBytes(text), signer.secretKey);
    const body = encodeKeyRevokeBody({
      v: 1,
      by: "device",
      signerDeviceId: signer.deviceId,
      text,
      sig: encodeBase64Url(sig),
    });
    return encodeBase64Url(encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }));
  }

  function makeWalletRevokeEnvelope(
    wallet: ReturnType<typeof generateAccountKey>,
    text: string,
  ): { sig: string; envelope: string } {
    const sig = signWalletText(wallet.secretKey, text);
    const body = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text,
      sig,
    });
    return {
      sig,
      envelope: encodeBase64Url(encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body })),
    };
  }

  it("revokes own device on sign-out via /v1/devices/revoke-self and blocks revoking another device", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const d1 = await linkDevice(account, wallet);
    const d2 = await linkDevice(account, wallet);
    expect(d1.registered?.statusCode).toBe(200);
    expect(d2.registered?.statusCode).toBe(200);

    // d1 cannot use revoke-self to revoke d2
    const crossEnv = makeDeviceRevokeEnvelope(account, d2.device, d1.device, d1.dirTopic!);
    const forbidden = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${d1.access}` },
      payload: { envelope: crossEnv },
    });
    expect(forbidden.statusCode).toBe(403);

    // d1 revokes itself
    const selfEnv = makeDeviceRevokeEnvelope(account, d1.device, d1.device, d1.dirTopic!);
    const ok = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${d1.access}` },
      payload: { envelope: selfEnv },
    });
    expect(ok.statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string; revocation?: unknown }> }).devices;
    expect(rows.find((r) => r.deviceId === d1.device.deviceId)?.status).toBe("revoked");
    expect(rows.find((r) => r.deviceId === d1.device.deviceId)?.revocation).toBeTruthy();
    expect(rows.find((r) => r.deviceId === d2.device.deviceId)?.status).toBe("active");
  });

  it("B2: enforces 5-device cap on prepare & register even with same installation id, and supports atomic signed replacement", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const installA = "install_aaaaaaaa_11111111";
    const first = await linkDevice(account, wallet, installA);
    expect(first.registered?.statusCode).toBe(200);

    // Prepare a second device on installA while at 4 active (so prepare succeeds before cap)
    for (let i = 0; i < 3; i++) {
      const extra = await linkDevice(account, wallet, `install_other_${i}_22222222`);
      expect(extra.registered?.statusCode).toBe(200);
    }
    const preparedBeforeCap = await prepareOnly(account, installA);
    expect(preparedBeforeCap.prepared.statusCode).toBe(200);
    const prepData = preparedBeforeCap.prepared.json() as { template: string; dirTopic: string };

    // Link a 5th device so account is now at 5/5 active.
    const fifth = await linkDevice(account, wallet, "install_fifth_55555555");
    expect(fifth.registered?.statusCode).toBe(200);

    // B2: Unauthenticated prepare with same installation header MUST NOT skip the cap.
    const blockedPrep = await prepareOnly(account, installA);
    expect(blockedPrep.prepared.statusCode).toBe(409);

    // B2: Registering the pre-prepared same-installation device WITHOUT a signed revoke MUST fail 409.
    const noRevokeReg = await api().app.inject({
      remoteAddress: "10.2.0.1",
      method: "POST",
      url: "/v1/devices/register",
      headers: preparedBeforeCap.headers,
      payload: {
        text: prepData.template,
        sig: signWalletText(wallet.secretKey, prepData.template),
        keyType: "ed25519",
      },
    });
    expect(noRevokeReg.statusCode).toBe(409);

    // B2: Registering WITH a valid signed replaceRevokeEnvelope atomically revokes first & registers new (stays at 5).
    const replaceRevokeEnvelope = makeDeviceRevokeEnvelope(account, first.device, first.device, prepData.dirTopic);
    const atomicReg = await api().app.inject({
      remoteAddress: "10.2.0.2",
      method: "POST",
      url: "/v1/devices/register",
      headers: preparedBeforeCap.headers,
      payload: {
        text: prepData.template,
        sig: signWalletText(wallet.secretKey, prepData.template),
        keyType: "ed25519",
        replaceRevokeEnvelope,
      },
    });
    expect(atomicReg.statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string; revocation?: unknown }> }).devices;
    expect(rows.filter((r) => r.status === "active")).toHaveLength(5);
    const oldRow = rows.find((r) => r.deviceId === first.device.deviceId);
    expect(oldRow?.status).toBe("revoked");
    expect(oldRow?.revocation).toBeTruthy();
  });

  it("C1: 4 active devices + 4 concurrent registrations leaves at most 5 active", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    for (let i = 0; i < 4; i++) {
      const linked = await linkDevice(account, wallet, `install_base_${i}_11111111`);
      expect(linked.registered?.statusCode).toBe(200);
    }

    // Prepare 4 distinct devices while at 4 active.
    const preps = await Promise.all(
      [0, 1, 2, 3].map((i) => prepareOnly(account, `install_race_${i}_99999999`)),
    );
    expect(preps.every((p) => p.prepared.statusCode === 200)).toBe(true);

    // Fire all 4 registrations concurrently.
    const results = await Promise.all(
      preps.map((p, idx) => {
        const body = p.prepared.json() as { template: string };
        return api().app.inject({
          remoteAddress: `10.3.0.${idx + 1}`,
          method: "POST",
          url: "/v1/devices/register",
          headers: p.headers,
          payload: {
            text: body.template,
            sig: signWalletText(wallet.secretKey, body.template),
            keyType: "ed25519",
          },
        });
      }),
    );

    const okCount = results.filter((r) => r.statusCode === 200).length;
    const capCount = results.filter((r) => r.statusCode === 409).length;
    expect(okCount).toBe(1);
    expect(capCount).toBe(3);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const rows = (dir.json() as { devices: Array<{ status: string }> }).devices;
    expect(rows.filter((r) => r.status === "active")).toHaveLength(5);
  });

  it("B1 + C2 + Nits: wallet revoke requires signed KEY_REVOKE targeting challenged device, publishes verifiable revocation, and drops deviceSigningKeyHex from manage/list", async () => {
    const accountA = uniqueAccount();
    const walletA = generateAccountKey();
    api().fakeRelay.setAccountKey(accountA, { type: "ED25519", keyHex: walletA.keyHex });

    const dA1 = await linkDevice(accountA, walletA);
    const dA2 = await linkDevice(accountA, walletA);
    expect(dA1.registered?.statusCode).toBe(200);
    expect(dA2.registered?.statusCode).toBe(200);

    // manage/list omits deviceSigningKeyHex and includes lastSeen
    const listChRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/challenge",
      payload: { account: accountA, action: "list" },
    });
    const listCh = listChRes.json() as { nonce: string; text: string };
    const listRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/list",
      payload: {
        account: accountA,
        nonce: listCh.nonce,
        sig: signWalletText(walletA.secretKey, listCh.text),
        keyType: "ed25519",
      },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = (listRes.json() as { devices: Array<Record<string, unknown>> }).devices;
    expect(listed).toHaveLength(2);
    expect(listed[0]).not.toHaveProperty("deviceSigningKeyHex");
    expect(typeof listed[0]?.lastSeen).toBe("string");

    // Challenge for dA1
    const revChRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/challenge",
      payload: { account: accountA, action: "revoke", deviceId: dA1.device.deviceId },
    });
    expect(revChRes.statusCode).toBe(200);
    const revCh = revChRes.json() as { nonce: string; text: string };

    // B1: Missing envelope is rejected (400).
    const noEnv = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA1.device.deviceId,
        nonce: revCh.nonce,
        sig: signWalletText(walletA.secretKey, revCh.text),
        keyType: "ed25519",
      },
    });
    expect(noEnv.statusCode).toBe(400);

    // C2: Envelope targeting dA2 while challenge is for dA1 is rejected (400); neither revoked.
    const wrongTargetEnv = makeDeviceRevokeEnvelope(accountA, dA2.device, dA2.device, dA1.dirTopic!);
    const mismatch = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA1.device.deviceId,
        nonce: revCh.nonce,
        sig: signWalletText(walletA.secretKey, revCh.text),
        keyType: "ed25519",
        envelope: wrongTargetEnv,
      },
    });
    expect(mismatch.statusCode).toBe(400);

    // B1: Valid wallet-signed KEY_REVOKE envelope succeeds and stores verifiable revocation in directory.
    const { sig, envelope } = makeWalletRevokeEnvelope(walletA, revCh.text);
    const okRev = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA1.device.deviceId,
        nonce: revCh.nonce,
        sig,
        keyType: "ed25519",
        envelope,
      },
    });
    expect(okRev.statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${accountA}` });
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string; revocation?: unknown }> }).devices;
    const revRow = rows.find((r) => r.deviceId === dA1.device.deviceId);
    expect(revRow?.status).toBe("revoked");
    expect(revRow?.revocation).toBeTruthy();
    expect(rows.find((r) => r.deviceId === dA2.device.deviceId)?.status).toBe("active");
  });

  it("C7: /v1/devices/replaced binds to caller's stored installation_id and ignores spoofed header", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const installA = "install_real_a_11111111";
    const installB = "install_real_b_22222222";
    const d1 = await linkDevice(account, wallet, installA);
    const d2 = await linkDevice(account, wallet, installB);
    expect(d1.registered?.statusCode).toBe(200);
    expect(d2.registered?.statusCode).toBe(200);

    // d2 sends installA in header; server MUST ignore the header and return null (d2 has no other device on installB).
    const spoofed = await api().app.inject({
      method: "GET",
      url: "/v1/devices/replaced",
      headers: {
        authorization: `Bearer ${d2.access}`,
        "x-gram-installation-id": installA,
      },
    });
    expect(spoofed.statusCode).toBe(200);
    expect((spoofed.json() as { deviceId: string | null }).deviceId).toBeNull();
  });

  it("R2-C1: at 5 active devices, prepare proceeds only when replace is declared for the same installation, and a signed replace keeps 5", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const installA = "install_relink_a_11111111";
    const first = await linkDevice(account, wallet, installA);
    expect(first.registered?.statusCode).toBe(200);
    for (let i = 0; i < 4; i++) {
      const extra = await linkDevice(account, wallet, `install_relink_other_${i}_2222`);
      expect(extra.registered?.statusCode).toBe(200);
    }

    const prepare = (installation: string, declare: boolean) => {
      const device = generateDevice();
      const headers: Record<string, string> = { "x-gram-installation-id": installation };
      if (declare) headers["x-gram-replace-device"] = "1";
      return api().app
        .inject({
          remoteAddress: `10.9.${Math.floor(seq / 200) % 250}.${(seq++ % 200) + 1}`,
          method: "POST",
          url: "/v1/devices/prepare",
          headers,
          payload: { account, devicePk: device.devicePk },
        })
        .then((prepared) => ({ device, prepared, headers }));
    };

    // Without declaring a replace, prepare at the cap is refused even for the same installation.
    expect((await prepare(installA, false)).prepared.statusCode).toBe(409);
    // Declaring a replace for an installation with no active device is refused.
    expect((await prepare("install_unknown_99999999", true)).prepared.statusCode).toBe(409);

    // Declaring a replace for the same installation proceeds at the cap.
    const relink = await prepare(installA, true);
    expect(relink.prepared.statusCode).toBe(200);
    const prep = relink.prepared.json() as { template: string; dirTopic: string };

    // The wiped browser learns which device it replaces.
    const cand = await api().app.inject({
      method: "GET",
      url: `/v1/devices/replace-candidate?account=${account}`,
      headers: { "x-gram-installation-id": installA },
    });
    expect(cand.statusCode).toBe(200);
    expect((cand.json() as { deviceId: string }).deviceId).toBe(first.device.deviceId);

    const register = (replaceRevokeEnvelope?: string) =>
      api().app.inject({
        remoteAddress: `10.8.${Math.floor(seq / 200) % 250}.${(seq++ % 200) + 1}`,
        method: "POST",
        url: "/v1/devices/register",
        headers: relink.headers,
        payload: {
          text: prep.template,
          sig: signWalletText(wallet.secretKey, prep.template),
          keyType: "ed25519",
          ...(replaceRevokeEnvelope ? { replaceRevokeEnvelope } : {}),
        },
      });

    // Register without the signed replacement is still refused at the cap.
    expect((await register()).statusCode).toBe(409);

    // Wallet-signed replacement revoke for the old same-installation device.
    const text = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: first.device.deviceId,
      deviceSigningKeyHex: Buffer.from(first.device.publicKey).toString("hex"),
      dirTopic: prep.dirTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "ef".repeat(16),
    });
    const { envelope } = makeWalletRevokeEnvelope(wallet, text);
    expect((await register(envelope)).statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string; revocation?: unknown }> }).devices;
    expect(rows.filter((r) => r.status === "active")).toHaveLength(5);
    const oldRow = rows.find((r) => r.deviceId === first.device.deviceId);
    expect(oldRow?.status).toBe("revoked");
    expect(oldRow?.revocation).toBeTruthy();
    expect(rows.find((r) => r.deviceId === relink.device.deviceId)?.status).toBe("active");
  });
});
