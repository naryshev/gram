import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  WALLET_SIGNIN_BINDING_LIFETIME_MS,
  buildBindingText,
  buildRevocationText,
  buildWalletSigninMessage,
  decodeKeyBindingBody,
  decodeKeyRevokeBody,
  deriveDeviceId,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
  isoSeconds,
  parseBindingAny,
  parseRevocationAny,
  type WalletSigninMessageFields,
} from "../src/index.js";

const KEY_A_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(1));
const KEY_B_BYTES = ed25519.getPublicKey(new Uint8Array(32).fill(2));
const KEY_A = [...KEY_A_BYTES].map((b) => b.toString(16).padStart(2, "0")).join("");
const KEY_B = [...KEY_B_BYTES].map((b) => b.toString(16).padStart(2, "0")).join("");
const DEV_A = deriveDeviceId(KEY_A_BYTES);
const DEV_B = deriveDeviceId(KEY_B_BYTES);
const NONCE = "11".repeat(16);
const ISSUED_AT = "2027-01-01T00:00:00Z";
const AUTH_EXPIRES_AT = "2027-01-01T00:05:00Z";
const BINDING_EXPIRES_AT = isoSeconds(new Date(Date.parse(ISSUED_AT) + WALLET_SIGNIN_BINDING_LIFETIME_MS));

function sampleV2Fields(overrides: Partial<WalletSigninMessageFields> = {}): WalletSigninMessageFields {
  return {
    account: "0.0.9690555",
    deviceId: DEV_A,
    deviceSigningKeyHex: KEY_A,
    inboxTopic: "0.0.9999",
    dirTopic: "0.0.8888",
    domain: "app.usegram.app",
    network: "mainnet",
    issuedAt: ISSUED_AT,
    authExpiresAt: AUTH_EXPIRES_AT,
    expiresAt: BINDING_EXPIRES_AT,
    nonce: NONCE,
    revokeDeviceId: null,
    revokeDeviceSigningKeyHex: null,
    ...overrides,
  };
}

describe("binding v1/v2 dispatcher (parseBindingAny & parseRevocationAny)", () => {
  it("parses v1 binding text with version 1", () => {
    const text = buildBindingText({
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: DEV_A,
      deviceSigningKeyHex: KEY_A,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      issuedAt: ISSUED_AT,
      expiresAt: BINDING_EXPIRES_AT,
      nonce: NONCE,
    });
    const parsed = parseBindingAny(text);
    expect(parsed).toEqual({
      version: 1,
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: DEV_A,
      deviceSigningKeyHex: KEY_A,
      inboxTopic: "0.0.9999",
      dirTopic: "0.0.8888",
      issuedAt: ISSUED_AT,
      expiresAt: BINDING_EXPIRES_AT,
      nonce: NONCE,
    });
  });

  it("parses v2 wallet sign-in text with version 2 and optional revoke fields", () => {
    const text = buildWalletSigninMessage(sampleV2Fields());
    const parsed = parseBindingAny(text);
    expect(parsed).toEqual({
      version: 2,
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: DEV_A,
      deviceSigningKeyHex: KEY_A,
      dirTopic: "0.0.8888",
      issuedAt: ISSUED_AT,
      nonce: NONCE,
      inboxTopic: "0.0.9999",
      domain: "app.usegram.app",
      authExpiresAt: AUTH_EXPIRES_AT,
      expiresAt: BINDING_EXPIRES_AT,
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
    });
  });

  it("rejects unknown versions and malformed binding texts", () => {
    const v3 = buildWalletSigninMessage(sampleV2Fields()).replace("v: 2", "v: 3");
    expect(parseBindingAny(v3)).toBeNull();
    expect(parseBindingAny(buildWalletSigninMessage(sampleV2Fields()) + "\nextra: 1")).toBeNull();
    expect(parseBindingAny("gram: bind-device v2\nnetwork: mainnet")).toBeNull();
  });

  it("parses v1 revocation and v2 combined sign-in revocation, rejecting v2 without revoke-device", () => {
    const v1Rev = buildRevocationText({
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: DEV_B,
      deviceSigningKeyHex: KEY_B,
      dirTopic: "0.0.8888",
      issuedAt: ISSUED_AT,
      nonce: NONCE,
    });
    expect(parseRevocationAny(v1Rev)?.version).toBe(1);

    const v2NoRev = buildWalletSigninMessage(sampleV2Fields());
    expect(parseRevocationAny(v2NoRev)).toBeNull();

    const v2WithRev = buildWalletSigninMessage(
      sampleV2Fields({
        revokeDeviceId: DEV_B,
        revokeDeviceSigningKeyHex: KEY_B,
      }),
    );
    expect(parseRevocationAny(v2WithRev)).toEqual({
      version: 2,
      network: "mainnet",
      account: "0.0.9690555",
      deviceId: DEV_B,
      deviceSigningKeyHex: KEY_B,
      dirTopic: "0.0.8888",
      issuedAt: ISSUED_AT,
      nonce: NONCE,
      domain: "app.usegram.app",
      authExpiresAt: AUTH_EXPIRES_AT,
      replacedByDeviceId: DEV_A,
    });
  });

  it("round-trips v1 and v2 KEY_BINDING and wallet KEY_REVOKE bodies, and rejects v2 device-signed revokes", () => {
    const v2BindText = buildWalletSigninMessage(sampleV2Fields());
    const encodedBind = encodeKeyBindingBody({ v: 1, kt: "ed25519", text: v2BindText, sig: "VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ" });
    expect(decodeKeyBindingBody(encodedBind)?.text).toBe(v2BindText);

    const v2RevText = buildWalletSigninMessage(
      sampleV2Fields({
        revokeDeviceId: DEV_B,
        revokeDeviceSigningKeyHex: KEY_B,
      }),
    );
    const encodedRev = encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: v2RevText,
      sig: "VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ",
    });
    expect(decodeKeyRevokeBody(encodedRev)?.text).toBe(v2RevText);

    // Device-signed revocations MUST remain v1 (both encode AND decode).
    expect(() =>
      encodeKeyRevokeBody({
        v: 1,
        by: "device",
        signerDeviceId: DEV_A,
        text: v2RevText,
        sig: "V".repeat(85) + "Q",
      }),
    ).toThrow(/canonical/i);
    const forgedDeviceV2 = new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        by: "device",
        signerDeviceId: DEV_A,
        text: v2RevText,
        sig: "V".repeat(85) + "Q",
      }),
    );
    expect(decodeKeyRevokeBody(forgedDeviceV2)).toBeNull();

    // v2 wallet revoke without revoke-device MUST be rejected.
    expect(() =>
      encodeKeyRevokeBody({
        v: 1,
        by: "wallet",
        kt: "ed25519",
        text: v2BindText,
        sig: "VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ",
      }),
    ).toThrow(/canonical/i);
  });
});
