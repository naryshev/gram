import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeBase64Url } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import {
  buildAuthText,
  deviceIdFromPk,
  formatExp,
  hashToken,
  randomNonce,
  verifyDeviceSignature,
} from "../src/auth/crypto.js";

describe("auth crypto", () => {
  it("issues a 22-character nonce and the spec auth text", () => {
    const nonce = randomNonce();
    expect(nonce).toHaveLength(22);
    expect(nonce).not.toMatch(/[+/=]/);
    const exp = formatExp(new Date("2026-12-26T21:00:00.000Z"));
    expect(exp).toBe("2026-12-26T21:00:00Z");
    expect(buildAuthText(nonce, exp)).toBe(`gram auth v1\nnonce:${nonce}\nexp:${exp}`);
  });

  it("verifies a device signature, including an even-length all-hex base64url encoding", () => {
    const { secretKey, publicKey } = ed25519.keygen();
    const devicePk = encodeBase64Url(publicKey);
    expect(deviceIdFromPk(devicePk)).toHaveLength(16);

    const text = buildAuthText(randomNonce(), "2026-12-26T21:00:00Z");
    const sig = encodeBase64Url(ed25519.sign(new TextEncoder().encode(text), secretKey));
    expect(verifyDeviceSignature(devicePk, text, sig)).toBe(true);
    expect(verifyDeviceSignature(devicePk, text, `${sig}=`)).toBe(false);

    const zeroSig = encodeBase64Url(new Uint8Array(64));
    expect(zeroSig).toHaveLength(86);
    expect(/^[0-9a-fA-F]+$/.test(zeroSig)).toBe(true);
    expect(verifyDeviceSignature(devicePk, text, zeroSig)).toBe(false);
  });

  it("hashes tokens without returning the raw secret", () => {
    expect(hashToken("refresh-token")).not.toBe("refresh-token");
    expect(hashToken("refresh-token")).toBe(hashToken("refresh-token"));
  });
});
