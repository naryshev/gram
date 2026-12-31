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

describe("device lifecycle: revoke-self, wallet revoke, stable installation replacement", () => {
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

  async function linkDevice(
    account: string,
    wallet: ReturnType<typeof generateAccountKey>,
    installationId?: string,
  ) {
    const device = generateDevice();
    const headers: Record<string, string> = {};
    if (installationId) headers["x-gram-installation-id"] = installationId;
    const prepared = await api().app.inject({
      remoteAddress: `10.0.0.${seq++}`,
      method: "POST",
      url: "/v1/devices/prepare",
      headers,
      payload: { account, devicePk: device.devicePk },
    });
    if (prepared.statusCode !== 200) return { device, prepared, registered: null, access: "" };
    const prep = prepared.json() as { template: string; dirTopic: string };
    const registered = await api().app.inject({
      remoteAddress: `10.0.1.${seq++}`,
      method: "POST",
      url: "/v1/devices/register",
      headers,
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    if (registered.statusCode !== 200) return { device, prepared, registered, access: "" };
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
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string }> }).devices;
    expect(rows.find((r) => r.deviceId === d1.device.deviceId)?.status).toBe("revoked");
    expect(rows.find((r) => r.deviceId === d2.device.deviceId)?.status).toBe("active");
  });

  it("re-linking same installation replaces previous device even at 5-device cap; different installation hits cap", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const installA = "install_aaaaaaaa_11111111";
    const first = await linkDevice(account, wallet, installA);
    expect(first.registered?.statusCode).toBe(200);
    for (let i = 0; i < 4; i++) {
      const extra = await linkDevice(account, wallet, `install_other_${i}_22222222`);
      expect(extra.registered?.statusCode).toBe(200);
    }

    // 6th device with a DIFFERENT installation hits the 5-device cap
    const blocked = await linkDevice(account, wallet, "install_new_blocked_333333");
    expect(blocked.prepared.statusCode).toBe(409);

    // Re-linking SAME installation succeeds after valid wallet signature
    const replaced = await linkDevice(account, wallet, installA);
    expect(replaced.registered?.statusCode).toBe(200);

    // /v1/devices/replaced identifies the previous active device for that installation
    const repRes = await api().app.inject({
      method: "GET",
      url: "/v1/devices/replaced",
      headers: {
        authorization: `Bearer ${replaced.access}`,
        "x-gram-installation-id": installA,
      },
    });
    expect(repRes.statusCode).toBe(200);
    const repBody = repRes.json() as { deviceId: string; deviceSigningKeyHex: string };
    expect(repBody.deviceId).toBe(first.device.deviceId);

    // New device revokes old device with a signed KEY_REVOKE so peers verify it
    const revokeEnv = makeDeviceRevokeEnvelope(account, first.device, replaced.device, replaced.dirTopic!);
    const revRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke",
      headers: { authorization: `Bearer ${replaced.access}` },
      payload: { envelope: revokeEnv },
    });
    expect(revRes.statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const rows = (dir.json() as { devices: Array<{ deviceId: string; status: string; revocation?: unknown }> }).devices;
    const oldRow = rows.find((r) => r.deviceId === first.device.deviceId);
    const newRow = rows.find((r) => r.deviceId === replaced.device.deviceId);
    expect(oldRow?.status).toBe("revoked");
    expect(oldRow?.revocation).toBeTruthy();
    expect(newRow?.status).toBe("active");
    expect(rows.filter((r) => r.status === "active")).toHaveLength(5);
  });

  it("wallet-signed manage list + revoke works at cap, prevents replay, and blocks cross-account revoke", async () => {
    const accountA = uniqueAccount();
    const walletA = generateAccountKey();
    api().fakeRelay.setAccountKey(accountA, { type: "ED25519", keyHex: walletA.keyHex });

    const accountB = uniqueAccount();
    const walletB = generateAccountKey();
    api().fakeRelay.setAccountKey(accountB, { type: "ED25519", keyHex: walletB.keyHex });

    const dA = await linkDevice(accountA, walletA);
    expect(dA.registered?.statusCode).toBe(200);

    // List devices with wallet challenge
    const listChRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/challenge",
      payload: { account: accountA, action: "list" },
    });
    expect(listChRes.statusCode).toBe(200);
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
    const listed = (listRes.json() as { devices: Array<{ deviceId: string; name: string; lastSeen: string }> }).devices;
    expect(listed.some((d) => d.deviceId === dA.device.deviceId && d.name && d.lastSeen)).toBe(true);

    // Replay of list challenge is rejected
    const replayList = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/list",
      payload: {
        account: accountA,
        nonce: listCh.nonce,
        sig: signWalletText(walletA.secretKey, listCh.text),
        keyType: "ed25519",
      },
    });
    expect(replayList.statusCode).toBe(401);

    // Wallet B cannot revoke Account A's device
    const revChRes = await api().app.inject({
      method: "POST",
      url: "/v1/devices/manage/challenge",
      payload: { account: accountA, action: "revoke", deviceId: dA.device.deviceId },
    });
    expect(revChRes.statusCode).toBe(200);
    const revCh = revChRes.json() as { nonce: string; text: string };
    const wrongWallet = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA.device.deviceId,
        nonce: revCh.nonce,
        sig: signWalletText(walletB.secretKey, revCh.text),
        keyType: "ed25519",
      },
    });
    expect(wrongWallet.statusCode).toBe(401);

    // Account A's wallet revokes its own device (same nonce wasn't burned by wrongWallet!)
    const goodRevoke = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA.device.deviceId,
        nonce: revCh.nonce,
        sig: signWalletText(walletA.secretKey, revCh.text),
        keyType: "ed25519",
      },
    });
    expect(goodRevoke.statusCode).toBe(200);

    // Replay of revoke challenge is rejected
    const replayRevoke = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account: accountA,
        deviceId: dA.device.deviceId,
        nonce: revCh.nonce,
        sig: signWalletText(walletA.secretKey, revCh.text),
        keyType: "ed25519",
      },
    });
    expect(replayRevoke.statusCode).toBe(401);
  });
});