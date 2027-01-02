import { and, eq } from "drizzle-orm";
import { devices } from "../src/db/schema.js";
import { assertRevocationPolicy } from "../src/directory/revocation-policy.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  EnvelopeKind,
  WALLET_SIGNIN_AUTH_TTL_MS,
  WALLET_SIGNIN_BINDING_LIFETIME_MS,
  buildRevocationText,
  buildWalletSigninMessage,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
  isoSeconds,
  parseRevocationAny,
} from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateAccountKey,
  generateDevice,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

function deviceProof(device: ReturnType<typeof generateDevice>, message: string): string {
  return encodeBase64Url(
    ed25519.sign(new TextEncoder().encode("gram/login-device/v2\n" + message), device.secretKey),
  );
}

describe("v2 binding & revocation parsers across directory endpoints", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>> | undefined;

  beforeAll(async () => {
    process.env.WALLET_SIGNIN_V2_ENABLED = "true";
    ctx = await setupApi();
  });

  afterAll(async () => {
    delete process.env.WALLET_SIGNIN_V2_ENABLED;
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
  function nextIp() {
    const n = seq++;
    return `10.2.${Math.floor(n / 200) % 250}.${(n % 200) + 1}`;
  }

  function makeV2Text(opts: {
    account: string;
    device: ReturnType<typeof generateDevice>;
    inboxTopic: string;
    dirTopic: string;
    revoke?: ReturnType<typeof generateDevice> | null;
    nonce?: string;
  }) {
    const now = Date.now();
    return buildWalletSigninMessage({
      domain: "app.usegram.app",
      network: "mainnet",
      account: opts.account,
      deviceId: opts.device.deviceId,
      deviceSigningKeyHex: Buffer.from(opts.device.publicKey).toString("hex"),
      inboxTopic: opts.inboxTopic,
      dirTopic: opts.dirTopic,
      revokeDeviceId: opts.revoke ? opts.revoke.deviceId : null,
      revokeDeviceSigningKeyHex: opts.revoke
        ? Buffer.from(opts.revoke.publicKey).toString("hex")
        : null,
      issuedAt: isoSeconds(new Date(now)),
      authExpiresAt: isoSeconds(new Date(now + WALLET_SIGNIN_AUTH_TTL_MS)),
      expiresAt: isoSeconds(new Date(now + WALLET_SIGNIN_BINDING_LIFETIME_MS)),
      nonce: opts.nonce ?? "aa".repeat(16),
    });
  }

  function wrapWalletRevoke(wallet: ReturnType<typeof generateAccountKey>, text: string) {
    const body = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text,
      sig: signWalletText(wallet.secretKey, text),
    });
    return encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
    );
  }

  async function issueAccess(account: string, device: ReturnType<typeof generateDevice>) {
    const ch = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    expect(ch.statusCode).toBe(200);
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
    expect(tok.statusCode).toBe(200);
    return (tok.json() as { access: string }).access;
  }

  async function prepare(account: string, device: ReturnType<typeof generateDevice>, installationId?: string) {
    const res = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/prepare",
      headers: installationId ? { "x-gram-installation-id": installationId } : {},
      payload: { account, devicePk: device.devicePk },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { template: string; dirTopic: string; inboxTopic: string };
  }

  async function linkV2Device(
    account: string,
    wallet: ReturnType<typeof generateAccountKey>,
    installationId = "install-v2-test-0001",
  ) {
    const device = generateDevice();
    const chRes = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/auth/wallet/challenge",
      payload: { account, devicePubKey: device.devicePk, installationId },
    });
    expect(chRes.statusCode).toBe(200);
    const ch = chRes.json() as {
      nonce: string;
      message: string;
      inboxTopic: string;
      deviceId: string;
    };
    const verRes = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/auth/wallet/verify",
      payload: {
        account,
        devicePubKey: device.devicePk,
        installationId,
        nonce: ch.nonce,
        signature: signWalletText(wallet.secretKey, ch.message),
        deviceSignature: deviceProof(device, ch.message),
      },
    });
    expect(verRes.statusCode).toBe(200);
    const ver = verRes.json() as { access: string };
    return { device, access: ver.access, inboxTopic: ch.inboxTopic, message: ch.message };
  }

  it("publishes v2 binding via wallet-signin, rejects v2 on legacy register/submit, and revokes via /v1/devices/revoke-self", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const { device, access, inboxTopic, message } = await linkV2Device(account, wallet);

    // Directory returns the v2 binding
    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    expect(dir.statusCode).toBe(200);
    const dirBody = dir.json() as { devices: Array<{ deviceId: string; status: string; binding: { text: string }; hcs: { topicId: string } }> };
    expect(dirBody.devices).toHaveLength(1);
    expect(dirBody.devices[0]!.status).toBe("active");
    expect(dirBody.devices[0]!.binding.text).toBe(message);
    const dirTopic = dirBody.devices[0]!.hcs.topicId;

    // Legacy /v1/devices/register and /v1/directory/submit KEY_BINDING must still reject v2 text
    const legacyReg = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/register",
      payload: { text: message, sig: signWalletText(wallet.secretKey, message), keyType: "ed25519" },
    });
    expect(legacyReg.statusCode).toBe(400);

    const bindEnv = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_BINDING,
        offchain: false,
        body: encodeKeyBindingBody({
          v: 1,
          kt: "ed25519",
          text: message,
          sig: signWalletText(wallet.secretKey, message),
        }),
      }),
    );
    const legacySubmit = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/directory/submit",
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: bindEnv },
    });
    expect(legacySubmit.statusCode).toBe(403);

    // Revoke self with a v2 revocation message (routes/devices.ts:230 + directory/service.ts:540)
    const replacement = generateDevice();
    const v2RevokeText = makeV2Text({
      account,
      device: replacement,
      inboxTopic,
      dirTopic,
      revoke: device,
      nonce: "22".repeat(16),
    });
    const revokeSelf = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: wrapWalletRevoke(wallet, v2RevokeText) },
    });
    expect(revokeSelf.statusCode).toBe(200);
  });

  it("accepts v2 KEY_REVOKE via /v1/directory/submit and /v1/devices/revoke", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const d1 = await linkV2Device(account, wallet, "install-v2-sub-1");
    const d2 = await linkV2Device(account, wallet, "install-v2-sub-2");
    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const dirTopic = (dir.json() as { devices: Array<{ hcs: { topicId: string } }> }).devices[0]!.hcs.topicId;

    const d3 = generateDevice();
    const v2RevText = makeV2Text({
      account,
      device: d3,
      inboxTopic: d2.inboxTopic,
      dirTopic,
      revoke: d2.device,
      nonce: "44".repeat(16),
    });
    const submitRev = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/directory/submit",
      headers: { authorization: `Bearer ${d1.access}` },
      payload: { envelope: wrapWalletRevoke(wallet, v2RevText) },
    });
    expect(submitRev.statusCode).toBe(200);
  });

  it("accepts v2 replaceRevokeEnvelope during /v1/devices/register replacement", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const installId = "install-v2-replace-0001";

    const d1 = await linkV2Device(account, wallet, installId);
    const d2 = generateDevice();
    const p2 = await prepare(account, d2, installId);
    const v2RevText = makeV2Text({
      account,
      device: d2,
      inboxTopic: p2.inboxTopic,
      dirTopic: p2.dirTopic,
      revoke: d1.device,
      nonce: "55".repeat(16),
    });
    const r2 = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/register",
      headers: { "x-gram-installation-id": installId },
      payload: {
        text: p2.template,
        sig: signWalletText(wallet.secretKey, p2.template),
        keyType: "ed25519",
        replaceRevokeEnvelope: wrapWalletRevoke(wallet, v2RevText),
      },
    });
    expect(r2.statusCode).toBe(200);

    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const devs = (dir.json() as { devices: Array<{ deviceId: string; status: string }> }).devices;
    expect(devs.find((d) => d.deviceId === d1.device.deviceId)?.status).toBe("revoked");
    expect(devs.find((d) => d.deviceId === d2.deviceId)?.status).toBe("active");
  });

  it("accepts v2 revocation via /v1/devices/revoke-wallet", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const d1 = await linkV2Device(account, wallet, "install-v2-manage-1");
    const dir = await api().app.inject({ method: "GET", url: `/v1/directory/${account}` });
    const dirTopic = (dir.json() as { devices: Array<{ hcs: { topicId: string } }> }).devices[0]!.hcs.topicId;

    const ch = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/manage/challenge",
      payload: { account, action: "revoke", deviceId: d1.device.deviceId },
    });
    expect(ch.statusCode).toBe(200);
    const challenge = ch.json() as { nonce: string; text: string };

    const d2 = generateDevice();
    const v2RevText = makeV2Text({
      account,
      device: d2,
      inboxTopic: d1.inboxTopic,
      dirTopic,
      revoke: d1.device,
      nonce: challenge.nonce,
    });

    const rev = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/revoke-wallet",
      payload: {
        account,
        deviceId: d1.device.deviceId,
        nonce: challenge.nonce,
        sig: signWalletText(wallet.secretKey, challenge.text),
        keyType: "ed25519",
        envelope: wrapWalletRevoke(wallet, v2RevText),
      },
    });
    expect(rev.statusCode).toBe(200);
  });

  it("keeps v1 binding and v1 revocation working across register and revoke-self", async () => {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });

    const d1 = generateDevice();
    const p1 = await prepare(account, d1);
    const r1 = await api().app.inject({
      remoteAddress: nextIp(),
      method: "POST",
      url: "/v1/devices/register",
      payload: { text: p1.template, sig: signWalletText(wallet.secretKey, p1.template), keyType: "ed25519" },
    });
    expect(r1.statusCode).toBe(200);
    const access = await issueAccess(account, d1);

    const v1Rev = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: d1.deviceId,
      deviceSigningKeyHex: Buffer.from(d1.publicKey).toString("hex"),
      dirTopic: p1.dirTopic,
      issuedAt: isoSeconds(new Date()),
      nonce: "cc".repeat(16),
    });
    const rev = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke-self",
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: wrapWalletRevoke(wallet, v1Rev) },
    });
    expect(rev.statusCode).toBe(200);
  });
type RevokeRoute = "revoke" | "revoke-wallet" | "revoke-self" | "directory-submit" | "replace";

  async function routeFixture(route: RevokeRoute) {
    const account = uniqueAccount();
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const installId = "install-v2-policy-" + seq++;
    const target = await linkV2Device(account, wallet, installId);
    const dir = await api().app.inject({ method: "GET", url: "/v1/directory/" + account });
    const dirTopic = (dir.json() as { devices: Array<{ hcs: { topicId: string } }> }).devices[0]!.hcs.topicId;
    const next = generateDevice();

    let nonce = "66".repeat(16);
    let managementText = "";
    let legacy: Awaited<ReturnType<typeof prepare>> | null = null;
    if (route === "revoke-wallet") {
      const ch = await api().app.inject({
        remoteAddress: nextIp(),
        method: "POST",
        url: "/v1/devices/manage/challenge",
        payload: { account, action: "revoke", deviceId: target.device.deviceId },
      });
      expect(ch.statusCode, ch.body).toBe(200);
      const challenge = ch.json() as { nonce: string; text: string };
      nonce = challenge.nonce;
      managementText = challenge.text;
    }
    if (route === "replace") legacy = await prepare(account, next, installId);

    const text = (override: { domain?: string; offsetMs?: number; noTarget?: boolean } = {}) => {
      const issued = Date.now() + (override.offsetMs ?? 0);
      const original = makeV2Text({
        account,
        device: next,
        inboxTopic: legacy?.inboxTopic ?? target.inboxTopic,
        dirTopic: legacy?.dirTopic ?? dirTopic,
        revoke: override.noTarget ? null : target.device,
        nonce,
      });
      return original
        .split("\n")
        .map((line) => {
          if (line.startsWith("domain: ")) return "domain: " + (override.domain ?? "app.usegram.app");
          if (line.startsWith("expires-at: "))
            return "expires-at: " + isoSeconds(new Date(issued + WALLET_SIGNIN_BINDING_LIFETIME_MS));
          if (line.startsWith("issued-at: ")) return "issued-at: " + isoSeconds(new Date(issued));
          if (line.startsWith("auth-expires-at: "))
            return "auth-expires-at: " + isoSeconds(new Date(issued + WALLET_SIGNIN_AUTH_TTL_MS));
          return line;
        })
        .join("\n");
    };

    const send = (envelope: string) => {
      const common = { remoteAddress: nextIp(), method: "POST" as const };
      switch (route) {
        case "revoke":
          return api().app.inject({ ...common, url: "/v1/devices/revoke", payload: { envelope } });
        case "revoke-wallet":
          return api().app.inject({
            ...common,
            url: "/v1/devices/revoke-wallet",
            payload: {
              account,
              deviceId: target.device.deviceId,
              nonce,
              sig: signWalletText(wallet.secretKey, managementText),
              keyType: "ed25519",
              envelope,
            },
          });
        case "revoke-self":
        case "directory-submit":
          return api().app.inject({
            ...common,
            url: route === "revoke-self" ? "/v1/devices/revoke-self" : "/v1/directory/submit",
            headers: { authorization: "Bearer " + target.access },
            payload: { envelope },
          });
        case "replace":
          return api().app.inject({
            ...common,
            url: "/v1/devices/register",
            headers: { "x-gram-installation-id": installId },
            payload: {
              text: legacy!.template,
              sig: signWalletText(wallet.secretKey, legacy!.template),
              keyType: "ed25519",
              replaceRevokeEnvelope: envelope,
            },
          });
      }
    };

    const raw = (message: string, signer: "wallet" | "device" = "wallet") => {
      const body =
        signer === "wallet"
          ? { v: 1, by: "wallet", kt: "ed25519", text: message, sig: signWalletText(wallet.secretKey, message) }
          : {
              v: 1,
              by: "device",
              signerDeviceId: target.device.deviceId,
              text: message,
              sig: encodeBase64Url(
                ed25519.sign(new TextEncoder().encode("gram/revoke/v1\n" + message), target.device.secretKey),
              ),
            };
      return encodeBase64Url(
        encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.KEY_REVOKE,
          offchain: false,
          body: new TextEncoder().encode(JSON.stringify(body)),
        }),
      );
    };

    const status = async () => {
      const rows = await api().db
        .select()
        .from(devices)
        .where(and(eq(devices.account, account), eq(devices.deviceId, target.device.deviceId)));
      return rows[0]?.status;
    };

    return { wallet, text, send, raw, status };
  }

  const routes: RevokeRoute[] = ["revoke", "revoke-wallet", "revoke-self", "directory-submit", "replace"];

  it.each(routes)("rejects a foreign-domain v2 revocation on %s", async (route) => {
    const f = await routeFixture(route);
    for (const domain of ["evil.example", "app.usegram.app.evil.example"]) {
      const res = await f.send(wrapWalletRevoke(f.wallet, f.text({ domain })));
      expect(res.statusCode, res.body).toBe(400);
      expect(await f.status()).toBe("active");
    }
    const valid = await f.send(wrapWalletRevoke(f.wallet, f.text()));
    expect(valid.statusCode, valid.body).toBe(200);
    expect(await f.status()).toBe("revoked");
  });

  it.each(routes)("rejects expired and future-dated v2 revocations on %s", async (route) => {
    const f = await routeFixture(route);
    for (const offsetMs of [-2 * 24 * 60 * 60 * 1000, -WALLET_SIGNIN_AUTH_TTL_MS - 1000, 120_000]) {
      const res = await f.send(wrapWalletRevoke(f.wallet, f.text({ offsetMs })));
      expect(res.statusCode, res.body).toBe(400);
      expect(await f.status()).toBe("active");
    }
    const valid = await f.send(
      wrapWalletRevoke(f.wallet, f.text({ offsetMs: route === "revoke" ? 30_000 : -240_000 })),
    );
    expect(valid.statusCode, valid.body).toBe(200);
    expect(await f.status()).toBe("revoked");
  });

  it.each(routes)("rejects a v2 sign-in message without a revoke target on %s", async (route) => {
    const f = await routeFixture(route);
    const res = await f.send(f.raw(f.text({ noTarget: true })));
    expect([400, 403], res.body).toContain(res.statusCode);
    if (route !== "revoke-self") expect(res.statusCode, res.body).toBe(400);
    expect(await f.status()).toBe("active");
  });

  it.each(routes)("rejects a device-signed v2 revocation on %s", async (route) => {
    const f = await routeFixture(route);
    const message = f.text();
    const res = await f.send(f.raw(message, "device"));
    expect([400, 403], res.body).toContain(res.statusCode);
    if (route !== "revoke-self") expect(res.statusCode, res.body).toBe(400);
    expect(await f.status()).toBe("active");

    expect(() => assertRevocationPolicy(api().runtime, "device", parseRevocationAny(message))).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  it("uses the configured sign-in domain for v2 revocations", async () => {
    const f = await routeFixture("revoke");
    const runtime = api().runtime;
    const previous = runtime.walletSigninDomain;
    runtime.walletSigninDomain = "custom.usegram.app";
    try {
      const defaultDomain = await f.send(wrapWalletRevoke(f.wallet, f.text()));
      expect(defaultDomain.statusCode, defaultDomain.body).toBe(400);
      expect(await f.status()).toBe("active");
      const custom = await f.send(wrapWalletRevoke(f.wallet, f.text({ domain: "custom.usegram.app" })));
      expect(custom.statusCode, custom.body).toBe(200);
      expect(await f.status()).toBe("revoked");
    } finally {
      runtime.walletSigninDomain = previous;
    }
  });
});
