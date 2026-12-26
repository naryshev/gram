import { describe, expect, it } from "vitest";
import {
  EnvelopeKind,
  buildBindingText,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
} from "@gram/protocol";
import { applyDirectoryMessage } from "../src/lib/directory.js";
import { LiveDirectory } from "../src/lib/live-directory.js";
import type { MirrorClient } from "../src/lib/mirror.js";

async function ed25519Account() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const privateKey = PrivateKey.generateED25519();
  return { privateKey, keyHex: privateKey.publicKey.toStringRaw() };
}

function mirrorFor(keyHex: string): MirrorClient {
  return {
    async getAccount(accountId) {
      return {
        accountId,
        tinybars: 1n,
        hbar: "0.00000001",
        keyType: "ED25519",
        keyHex,
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
}

describe("directory binding verification", () => {
  it("ignores an unsigned JSON directory payload", async () => {
    const directory = new LiveDirectory();
    const result = await applyDirectoryMessage({
      directory,
      mirror: mirrorFor("11".repeat(32)),
      directoryTopic: "0.0.77",
      message: {
        topicId: "0.0.77",
        firstSeq: 1,
        lastSeq: 1,
        consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
        payload: new TextEncoder().encode(JSON.stringify({ v: 1, account: "0.0.200" })),
      },
      activeDevices: new Map(),
      revoked: new Set(),
    });
    expect(result).toBeNull();
    expect(directory.head()).toBe(0);
  });

  it("accepts a wallet-signed KEY_BINDING verified against the mirror key", async () => {
    const { privateKey, keyHex } = await ed25519Account();
    const deviceKey = new Uint8Array(32).fill(7);
    const deviceId = deriveDeviceId(deviceKey);
    const deviceSigningKeyHex = [...deviceKey].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const stamp = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
    const text = buildBindingText({
      network: "mainnet",
      account: "0.0.100",
      deviceId,
      deviceSigningKeyHex,
      inboxTopic: "0.0.88",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "11".repeat(16),
    });
    const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    const sig = encodeBase64Url(privateKey.sign(prefix));
    const body = new Uint8Array(encodeKeyBindingBody({ v: 1, kt: "ed25519", text, sig }));
    const directory = new LiveDirectory();
    const consensusTimestamp = `${Math.floor(Date.now() / 1000)}.000000001`;
    const binding = await applyDirectoryMessage({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      message: {
        topicId: "0.0.77",
        firstSeq: 1,
        lastSeq: 1,
        consensusTimestamp,
        payload: encodeEnvelope({
          ver: 1,
          kind: EnvelopeKind.KEY_BINDING,
          offchain: false,
          body,
        }),
      },
      activeDevices: new Map(),
      revoked: new Set(),
    });
    expect(binding?.deviceId).toBe(deviceId);
    expect(directory.asOfAt(consensusTimestamp)).toBe(directory.head());
  });
});
