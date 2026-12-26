import { describe, expect, it } from "vitest";
import { encodeBase64Url } from "@gram/protocol";
import { verifyWalletSignature } from "../src/lib/wallet-verify.js";

describe("wallet signature verification", () => {
  it("accepts a Hedera-prefixed Ed25519 signature and rejects a different key", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const key = PrivateKey.generateED25519();
    const other = PrivateKey.generateED25519();
    const text = "gram: link device";
    const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    const signatureMapB64url = encodeBase64Url(key.sign(prefix));
    await expect(
      verifyWalletSignature({
        text,
        signatureMapB64url,
        key: { type: "ED25519", keyHex: key.publicKey.toStringRaw() },
      }),
    ).resolves.toBe(true);
    await expect(
      verifyWalletSignature({
        text,
        signatureMapB64url,
        key: { type: "ED25519", keyHex: other.publicKey.toStringRaw() },
      }),
    ).resolves.toBe(false);
  });
});
