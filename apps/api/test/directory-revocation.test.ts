import {
  EnvelopeKind,
  buildRevocationText,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateAccountKey,
  generateDevice,
  setupApi,
  signAuthText,
  signWalletText,
} from "./helpers.js";

describe("directory revocation envelopes (H-3)", () => {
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

  it("returns the signed KEY_REVOKE envelope and HCS metadata for revoked devices", async () => {
    const account = `0.0.${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const wallet = generateAccountKey();
    api().fakeRelay.setAccountKey(account, { type: "ED25519", keyHex: wallet.keyHex });
    const device = generateDevice();

    const prepared = await api().app.inject({
      method: "POST",
      url: "/v1/devices/prepare",
      payload: { account, devicePk: device.devicePk },
    });
    expect(prepared.statusCode).toBe(200);
    const prep = prepared.json() as { template: string; dirTopic: string };

    const registered = await api().app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        text: prep.template,
        sig: signWalletText(wallet.secretKey, prep.template),
        keyType: "ed25519",
      },
    });
    expect(registered.statusCode).toBe(200);
    const regBody = registered.json() as { sequence: number; consensusTimestamp: string };

    const challenge = await api().app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { account, devicePk: device.devicePk },
    });
    const issued = challenge.json() as { nonce: string; text: string };
    const tokenRes = await api().app.inject({
      method: "POST",
      url: "/v1/auth/token",
      payload: {
        account,
        devicePk: device.devicePk,
        nonce: issued.nonce,
        sig: signAuthText(device.secretKey, issued.text),
      },
    });
    const { access } = tokenRes.json() as { access: string };

    const revokeText = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: device.deviceId,
      deviceSigningKeyHex: Buffer.from(device.publicKey).toString("hex"),
      dirTopic: prep.dirTopic,
      issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      nonce: "ab".repeat(16),
    });
    const revokeBody = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: revokeText,
      sig: signWalletText(wallet.secretKey, revokeText),
    });
    const revokeEnvelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body: revokeBody }),
    );

    const revoked = await api().app.inject({
      method: "POST",
      url: "/v1/devices/revoke",
      headers: { authorization: `Bearer ${access}` },
      payload: { envelope: revokeEnvelope },
    });
    expect(revoked.statusCode).toBe(200);
    const revokeRes = revoked.json() as { sequence: number };
    expect(revokeRes.sequence).toBeGreaterThan(regBody.sequence);

    const dirRes = await api().app.inject({
      method: "GET",
      url: `/v1/directory/${account}`,
    });
    expect(dirRes.statusCode).toBe(200);
    const dirBody = dirRes.json() as {
      devices: Array<{
        deviceId: string;
        status: string;
        hcs: { topicId: string; sequence: number; consensusTimestamp: string };
        revocation?: {
          envelope: string;
          hcs: { topicId: string; sequence: number; consensusTimestamp: string };
        };
      }>;
    };
    expect(dirBody.devices).toHaveLength(1);
    const entry = dirBody.devices[0]!;
    expect(entry.status).toBe("revoked");
    expect(entry.revocation).toBeDefined();
    expect(entry.revocation?.envelope).toBe(revokeEnvelope);
    expect(entry.revocation?.hcs.topicId).toBe(prep.dirTopic);
    expect(entry.revocation?.hcs.sequence).toBe(revokeRes.sequence);
    expect(entry.revocation?.hcs.consensusTimestamp).toMatch(/^\d+\.\d{9}$/);
  });
});
