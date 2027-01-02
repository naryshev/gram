import { PrivateKey } from "@hiero-ledger/sdk";
import { describe, expect, it } from "vitest";
import { buildHistoryBackupUnlockText } from "@gram/crypto";

function prefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

describe("ECDSA history-backup signing", () => {
  it("shows that @hiero-ledger/sdk PrivateKey ECDSA sign is deterministic", () => {
    const key = PrivateKey.fromStringECDSA(
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    );
    const text = buildHistoryBackupUnlockText({
      account: "0.0.10857167",
      network: "mainnet",
      generation: 1,
      keyId: "11".repeat(16),
    });
    const message = prefixed(text);
    const first = key.sign(message);
    const second = key.sign(message);
    expect(first.byteLength).toBe(64);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
    expect(key.publicKey.verify(message, first)).toBe(true);
  });

  it("shows that SDK Ed25519 signMessage bytes are deterministic", () => {
    const key = PrivateKey.fromStringED25519(
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
    );
    const text = buildHistoryBackupUnlockText({
      account: "0.0.9690555",
      network: "mainnet",
      generation: 1,
      keyId: "11".repeat(16),
    });
    const message = prefixed(text);
    const first = key.sign(message);
    const second = key.sign(message);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
    expect(first.byteLength).toBe(64);
  });
});
