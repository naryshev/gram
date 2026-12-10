import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeBase64Url, decodeSignatureBase64Url, encodeBase64Url } from "../src/index.js";

describe("base64url", () => {
  it("round-trips non-empty payloads, including lengths that need no padding", () => {
    for (const length of [1, 2, 3, 4, 31, 32, 64]) {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = (i * 17 + 3) & 0xff;
      const encoded = encodeBase64Url(bytes);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(encoded.length % 4).not.toBe(1);
      expect(decodeBase64Url(encoded)).toEqual(bytes);
    }
  });

  it("round-trips the empty payload and rejects padding", () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253]);
    const encoded = encodeBase64Url(bytes);
    expect(encoded).toBe("AAECA_r7_P0");
    expect(decodeBase64Url(`${encoded}=`)).toBeNull();
    expect(decodeBase64Url(encoded.replaceAll("_", "/"))).toBeNull();
    expect(decodeBase64Url("A")).toBeNull();
    expect(encodeBase64Url(new Uint8Array())).toBe("");
    expect(decodeBase64Url("")).toEqual(new Uint8Array());
    expect(decodeSignatureBase64Url("")).toBeNull();
  });

  it("round-trips 10k random payloads", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 80 }), (bytes) => {
        const encoded = encodeBase64Url(bytes);
        return (
          decodeBase64Url(encoded)?.every((byte, index) => byte === bytes[index]) === true &&
          decodeBase64Url(encoded)?.length === bytes.length
        );
      }),
      { numRuns: 10_000 },
    );
  });

  it("rejects even-length hex-alphabet strings on the signature decoder only", () => {
    const encodedZero = encodeBase64Url(new Uint8Array([0]));
    expect(encodedZero).toBe("AA");
    expect(decodeBase64Url(encodedZero)).toEqual(new Uint8Array([0]));
    expect(decodeSignatureBase64Url(encodedZero)).toBeNull();
    expect(decodeSignatureBase64Url("00112233445566778899aabbccddeeff")).toBeNull();
    expect(decodeSignatureBase64Url("DEADBEEF")).toBeNull();

    const walletSig = encodeBase64Url(new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253]));
    expect(walletSig.length % 2).toBe(1);
    expect(decodeSignatureBase64Url(walletSig)).toEqual(
      new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253]),
    );
    expect(decodeSignatureBase64Url(walletSig.replaceAll("_", "/"))).toBeNull();
  });

  it("accepts a 64-byte Ed25519 signature and rejects its hex encoding", () => {
    const raw = new Uint8Array(64);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 13 + 7) & 0xff;
    const encoded = encodeBase64Url(raw);
    expect(encoded.length).toBe(86);
    expect(decodeSignatureBase64Url(encoded)).toEqual(raw);
    const hex = [...raw].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    expect(hex.length).toBe(128);
    expect(decodeSignatureBase64Url(hex)).toBeNull();
    expect(decodeSignatureBase64Url(`${encoded}==`)).toBeNull();
  });
});
