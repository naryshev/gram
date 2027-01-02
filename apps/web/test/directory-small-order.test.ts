import { afterEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  EnvelopeKind,
  buildBindingText,
  buildRevocationText,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { applyDirectoryMessage, verifyDirectoryBinding } from "../src/lib/directory.js";
import { LiveDirectory } from "../src/lib/live-directory.js";
import type { MirrorClient } from "../src/lib/mirror.js";

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const stamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");

afterEach(() => vi.restoreAllMocks());

async function fixture() {
  await import("../src/polyfills.js");
  const sdk = await import("@hiero-ledger/sdk");
  const wallet = sdk.PrivateKey.generateED25519();
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      return { accountId, tinybars: 0n, hbar: "0", keyType: "ED25519", keyHex: wallet.publicKey.toStringRaw() };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  const directory = new LiveDirectory();
  const activeDevices = new Map<string, Set<string>>();
  const revoked = new Set<string>();
  const now = Math.floor(Date.now() / 1000);
  const ts = (n: number) => now + "." + String(n).padStart(9, "0");

  function binding(raw: Uint8Array, sequence: number) {
    const deviceId = deriveDeviceId(raw);
    const text = buildBindingText({
      network: "mainnet",
      account: "0.0.100",
      deviceId,
      deviceSigningKeyHex: hex(raw),
      inboxTopic: "0.0.88",
      dirTopic: "0.0.77",
      issuedAt: stamp(new Date()),
      expiresAt: stamp(new Date(Date.now() + 86400000)),
      nonce: "11".repeat(16),
    });
    const prefix = Buffer.from("\x19Hedera Signed Message:\n" + new TextEncoder().encode(text).length);
    const sig = encodeBase64Url(wallet.sign(new Uint8Array(Buffer.concat([prefix, Buffer.from(text)]))));
    return {
      directory, mirror, directoryTopic: "0.0.77", account: "0.0.100" as const,
      deviceId, text, sig, keyType: "ed25519" as const, topicId: "0.0.77",
      sequence, consensusTimestamp: ts(sequence), status: "active" as const,
      activeDevices, revoked,
    };
  }
  return { sdk, directory, activeDevices, revoked, binding, mirror, ts };
}

describe("directory rejects small-order Ed25519 device keys", () => {
  it("rejects small-order bindings in ledger messages and directory verification", async () => {
    const small = [
      "0100000000000000000000000000000000000000000000000000000000000000",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "0000000000000000000000000000000000000000000000000000000000000000",
    ];
    for (const key of small) {
      const f = await fixture();
      const raw = Uint8Array.from(key.match(/../g)!.map((b) => parseInt(b, 16)));
      const input = f.binding(raw, 1);
      expect(await verifyDirectoryBinding(input)).toBeNull();
      const body = new Uint8Array(encodeKeyBindingBody({ v: 1, kt: "ed25519", text: input.text, sig: input.sig }));
      expect(await applyDirectoryMessage({
        directory: f.directory,
        mirror: f.mirror,
        directoryTopic: "0.0.77",
        message: {
          topicId: "0.0.77", firstSeq: 1, lastSeq: 1,
          consensusTimestamp: f.ts(1),
          payload: encodeEnvelope({ ver: 1, offchain: false, kind: EnvelopeKind.KEY_BINDING, body }),
        },
        activeDevices: f.activeDevices,
        revoked: f.revoked,
      })).toBeNull();
      expect(await f.directory.activeDevices("0.0.100", f.directory.head())).toHaveLength(0);
    }

    const f = await fixture();
    const normal = ed25519.getPublicKey(new Uint8Array(32).fill(7));
    expect(await verifyDirectoryBinding(f.binding(normal, 1))).not.toBeNull();
  });

  it("rejects a revocation signed by a previously stored small-order device key", async () => {
    const f = await fixture();
    const weak = new Uint8Array(32);
    weak[0] = 1;
    const weakId = deriveDeviceId(weak);
    // A binding accepted before this check was added.
    f.directory.bind({ network: "mainnet", account: "0.0.100", deviceId: weakId, signaturePublicKey: weak });

    const target = ed25519.getPublicKey(new Uint8Array(32).fill(9));
    const input = f.binding(target, 1);
    expect(await verifyDirectoryBinding(input)).not.toBeNull();
    const text = buildRevocationText({
      network: "mainnet",
      account: "0.0.100",
      deviceId: input.deviceId,
      deviceSigningKeyHex: hex(target),
      dirTopic: "0.0.77",
      issuedAt: stamp(new Date()),
      nonce: "77".repeat(16),
    });
    const signature = new Uint8Array(64);
    signature[0] = 1;
    const body = new Uint8Array(encodeKeyRevokeBody({
      v: 1, by: "device", signerDeviceId: weakId, text, sig: encodeBase64Url(signature),
    }));
    const fromBytes = vi.spyOn(f.sdk.PublicKey, "fromBytesED25519");
    await verifyDirectoryBinding({
      ...input,
      status: "revoked",
      revocation: {
        envelope: encodeBase64Url(encodeEnvelope({ ver: 1, offchain: false, kind: EnvelopeKind.KEY_REVOKE, body })),
        hcs: { topicId: "0.0.77", sequence: 2, consensusTimestamp: f.ts(2) },
      },
    });
    expect(f.revoked.has("0.0.100/" + input.deviceId)).toBe(false);
    expect(fromBytes).not.toHaveBeenCalled();
  });
});
