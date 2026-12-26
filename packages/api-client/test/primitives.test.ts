import { encodeBase64Url } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import {
  AccountIdSchema,
  BlobIdSchema,
  BlobSizeSchema,
  BlobsCreateRequestSchema,
  DevicePkSchema,
  Sha256B64UrlSchema,
  SignatureSchema,
} from "../src/index.js";

function b64url(bytes: Uint8Array): string {
  return encodeBase64Url(bytes);
}

describe("account ids", () => {
  it("accepts 0.0.<num> and rejects 0x addresses and other spellings", () => {
    expect(AccountIdSchema.parse("0.0.12345")).toBe("0.0.12345");
    expect(AccountIdSchema.parse("0.0.0")).toBe("0.0.0");
    expect(AccountIdSchema.parse("0.0.9223372036854775807")).toBe("0.0.9223372036854775807");
    expect(AccountIdSchema.safeParse("0x0000000000000000000000000000000000000001").success).toBe(
      false,
    );
    expect(AccountIdSchema.safeParse("0.0.0123").success).toBe(false);
    expect(AccountIdSchema.safeParse("1.0.1").success).toBe(false);
    expect(AccountIdSchema.safeParse("0.0.9223372036854775808").success).toBe(false);
  });
});

describe("base64url fields", () => {
  it("accepts a 32-byte sha256 as 43-char unpadded base64url", () => {
    const digest = new Uint8Array(32);
    digest[0] = 0xff;
    const encoded = b64url(digest);
    expect(encoded).toHaveLength(43);
    expect(encoded.includes("=")).toBe(false);
    expect(Sha256B64UrlSchema.parse(encoded)).toBe(encoded);
  });

  it("rejects padded, standard, hex, and wrong-length sha256", () => {
    const encoded = b64url(new Uint8Array(32));
    expect(Sha256B64UrlSchema.safeParse(`${encoded}=`).success).toBe(false);
    expect(Sha256B64UrlSchema.safeParse(`+${encoded.slice(1)}`).success).toBe(false);
    expect(Sha256B64UrlSchema.safeParse("aa".repeat(32)).success).toBe(false);
    expect(Sha256B64UrlSchema.safeParse(b64url(new Uint8Array(31))).success).toBe(false);
  });

  it("requires blobId to be exactly 22 unpadded base64url characters", () => {
    const id = b64url(new Uint8Array(16));
    expect(id).toHaveLength(22);
    expect(BlobIdSchema.parse(id)).toBe(id);
    expect(BlobIdSchema.safeParse(`${id}=`).success).toBe(false);
    expect(BlobIdSchema.safeParse(id.slice(0, 21)).success).toBe(false);
    expect(BlobIdSchema.safeParse(`${id}A`).success).toBe(false);
    expect(BlobIdSchema.safeParse("!!!!!!!!!!!!!!!!!!!!!!").success).toBe(false);
  });

  it("accepts a 32-byte devicePk and a 64-byte signature", () => {
    expect(DevicePkSchema.parse(b64url(new Uint8Array(32)))).toHaveLength(43);
    expect(SignatureSchema.parse(b64url(new Uint8Array(64)))).toHaveLength(86);
    expect(SignatureSchema.safeParse("aa".repeat(64)).success).toBe(false);
    expect(DevicePkSchema.safeParse(`${b64url(new Uint8Array(32))}=`).success).toBe(false);
  });
});

describe("blob size", () => {
  const sha256 = encodeBase64Url(new Uint8Array(32));

  it("rejects size 0 and accepts size 1", () => {
    expect(BlobSizeSchema.safeParse(0).success).toBe(false);
    expect(BlobSizeSchema.parse(1)).toBe(1);
    expect(BlobsCreateRequestSchema.safeParse({ size: 0, sha256, purpose: "body" }).success).toBe(
      false,
    );
    expect(BlobsCreateRequestSchema.parse({ size: 1, sha256, purpose: "body" }).size).toBe(1);
  });

  it("rejects unknown purpose and oversize for the purpose cap", () => {
    expect(
      BlobsCreateRequestSchema.safeParse({ size: 1, sha256, purpose: "binding" }).success,
    ).toBe(false);
    expect(
      BlobsCreateRequestSchema.safeParse({ size: 256 * 1024 + 1, sha256, purpose: "body" }).success,
    ).toBe(false);
    expect(BlobsCreateRequestSchema.parse({ size: 256 * 1024, sha256, purpose: "body" }).size).toBe(
      256 * 1024,
    );
  });
});
