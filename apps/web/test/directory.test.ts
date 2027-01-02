import { describe, expect, it } from "vitest";
import {
  EnvelopeKind,
  buildBindingText,
  buildRevocationText,
  deriveDeviceId,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyBindingBody,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import {
  applyDirectoryMessage,
  applyDirectorySnapshot,
  verifyDirectoryBinding,
  type DirectorySnapshotDevice,
} from "../src/lib/directory.js";
import { LiveDirectory } from "../src/lib/live-directory.js";
import type { MirrorClient } from "../src/lib/mirror.js";

async function ed25519Account() {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const privateKey = PrivateKey.generateED25519();
  return { privateKey, keyHex: privateKey.publicKey.toStringRaw() };
}

function signWallet(privateKey: { sign: (bytes: Uint8Array) => Uint8Array }, text: string): string {
  const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
  return encodeBase64Url(privateKey.sign(prefix));
}

function stamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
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
    const deviceSigningKeyHex = hexOf(deviceKey);
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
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
    const sig = signWallet(privateKey, text);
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

  it("rejects verifyDirectoryBinding when topicId does not match directoryTopic", async () => {
    const { privateKey, keyHex } = await ed25519Account();
    const deviceKey = new Uint8Array(32).fill(9);
    const deviceId = deriveDeviceId(deviceKey);
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const text = buildBindingText({
      network: "mainnet",
      account: "0.0.100",
      deviceId,
      deviceSigningKeyHex: hexOf(deviceKey),
      inboxTopic: "0.0.88",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "22".repeat(16),
    });
    const sig = signWallet(privateKey, text);
    const directory = new LiveDirectory();
    const activeDevices = new Map<string, Set<string>>();
    const revoked = new Set<string>();
    const consensusTimestamp = `${Math.floor(Date.now() / 1000)}.000000001`;

    const result = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.9999",
      sequence: 1,
      consensusTimestamp,
      status: "active",
      activeDevices,
      revoked,
    });

    expect(result).toBeNull();
    expect(directory.head()).toBe(0);
    expect(activeDevices.size).toBe(0);
  });

  it("rejects status: revoked without a valid signed KEY_REVOKE envelope and preserves active device", async () => {
    const { privateKey, keyHex } = await ed25519Account();
    const deviceKey = new Uint8Array(32).fill(11);
    const deviceId = deriveDeviceId(deviceKey);
    const deviceSigningKeyHex = hexOf(deviceKey);
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const text = buildBindingText({
      network: "mainnet",
      account: "0.0.100",
      deviceId,
      deviceSigningKeyHex,
      inboxTopic: "0.0.88",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "33".repeat(16),
    });
    const sig = signWallet(privateKey, text);
    const directory = new LiveDirectory();
    const activeDevices = new Map<string, Set<string>>();
    const revoked = new Set<string>();
    const nowSec = Math.floor(Date.now() / 1000);
    const bindTs = `${nowSec}.000000001`;

    // Bind legitimate active device first
    const bound = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "active",
      activeDevices,
      revoked,
    });
    expect(bound?.deviceId).toBe(deviceId);
    expect(activeDevices.get("0.0.100")?.has(deviceId)).toBe(true);

    // 1. Missing revocation envelope -> must NOT revoke active device
    const missingEnv = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "revoked",
      activeDevices,
      revoked,
    });
    expect(missingEnv).toBeNull();
    expect(revoked.has(`0.0.100/${deviceId}`)).toBe(false);
    expect(activeDevices.get("0.0.100")?.has(deviceId)).toBe(true);
    expect(await directory.activeDevices("0.0.100", directory.head())).toHaveLength(1);

    // 2. Forged signature from attacker wallet -> must NOT revoke active device
    const attacker = await ed25519Account();
    const revokeText = buildRevocationText({
      network: "mainnet",
      account: "0.0.100",
      deviceId,
      deviceSigningKeyHex,
      dirTopic: "0.0.77",
      issuedAt: stamp(new Date()),
      nonce: "44".repeat(16),
    });
    const forgedBody = new Uint8Array(encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: revokeText,
      sig: signWallet(attacker.privateKey, revokeText),
    }));
    const forgedEnvelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body: forgedBody }),
    );
    const forgedResult = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "revoked",
      revocation: {
        envelope: forgedEnvelope,
        hcs: {
          topicId: "0.0.77",
          sequence: 2,
          consensusTimestamp: `${nowSec}.000000002`,
        },
      },
      activeDevices,
      revoked,
    });
    expect(forgedResult).toBeNull();
    expect(revoked.has(`0.0.100/${deviceId}`)).toBe(false);
    expect(activeDevices.get("0.0.100")?.has(deviceId)).toBe(true);

    // 3. Valid wallet-signed KEY_REVOKE with wrong revocation hcs.topicId -> rejected
    const validBody = new Uint8Array(encodeKeyRevokeBody({
      v: 1,
      by: "wallet",
      kt: "ed25519",
      text: revokeText,
      sig: signWallet(privateKey, revokeText),
    }));
    const validEnvelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body: validBody }),
    );
    const wrongTopic = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "revoked",
      revocation: {
        envelope: validEnvelope,
        hcs: {
          topicId: "0.0.9999",
          sequence: 2,
          consensusTimestamp: `${nowSec}.000000002`,
        },
      },
      activeDevices,
      revoked,
    });
    expect(wrongTopic).toBeNull();
    expect(revoked.has(`0.0.100/${deviceId}`)).toBe(false);

    // 4. Valid wallet-signed KEY_REVOKE with valid metadata -> revokes device cleanly
    const revokedResult = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "revoked",
      revocation: {
        envelope: validEnvelope,
        hcs: {
          topicId: "0.0.77",
          sequence: 2,
          consensusTimestamp: `${nowSec}.000000002`,
        },
      },
      activeDevices,
      revoked,
    });
    expect(revokedResult).toBeNull();
    expect(revoked.has(`0.0.100/${deviceId}`)).toBe(true);
    expect(activeDevices.get("0.0.100")?.has(deviceId)).toBe(false);
    expect(await directory.activeDevices("0.0.100", directory.head())).toHaveLength(0);

    // 5. Once cryptographically revoked, a later status: active claim cannot re-activate it
    const reactivated = await verifyDirectoryBinding({
      directory,
      mirror: mirrorFor(keyHex),
      directoryTopic: "0.0.77",
      account: "0.0.100",
      deviceId,
      text,
      sig,
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: bindTs,
      status: "active",
      activeDevices,
      revoked,
    });
    expect(reactivated).toBeNull();
    expect(await directory.activeDevices("0.0.100", directory.head())).toHaveLength(0);
  });

  it("verifies a device-signed KEY_REVOKE from an active sibling device", async () => {
    const wallet = await ed25519Account();
    const sibling = await ed25519Account();
    const target = await ed25519Account();
    const siblingRaw = sibling.privateKey.publicKey.toBytesRaw();
    const targetRaw = target.privateKey.publicKey.toBytesRaw();
    const siblingId = deriveDeviceId(siblingRaw);
    const targetId = deriveDeviceId(targetRaw);
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const nowSec = Math.floor(Date.now() / 1000);

    const siblingText = buildBindingText({
      network: "mainnet",
      account: "0.0.200",
      deviceId: siblingId,
      deviceSigningKeyHex: hexOf(siblingRaw),
      inboxTopic: "0.0.88",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "55".repeat(16),
    });
    const targetText = buildBindingText({
      network: "mainnet",
      account: "0.0.200",
      deviceId: targetId,
      deviceSigningKeyHex: hexOf(targetRaw),
      inboxTopic: "0.0.89",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "66".repeat(16),
    });

    const directory = new LiveDirectory();
    const activeDevices = new Map<string, Set<string>>();
    const revoked = new Set<string>();
    const mirror = mirrorFor(wallet.keyHex);

    await verifyDirectoryBinding({
      directory,
      mirror,
      directoryTopic: "0.0.77",
      account: "0.0.200",
      deviceId: siblingId,
      text: siblingText,
      sig: signWallet(wallet.privateKey, siblingText),
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 1,
      consensusTimestamp: `${nowSec}.000000001`,
      status: "active",
      activeDevices,
      revoked,
    });
    await verifyDirectoryBinding({
      directory,
      mirror,
      directoryTopic: "0.0.77",
      account: "0.0.200",
      deviceId: targetId,
      text: targetText,
      sig: signWallet(wallet.privateKey, targetText),
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 2,
      consensusTimestamp: `${nowSec}.000000002`,
      status: "active",
      activeDevices,
      revoked,
    });
    expect(await directory.activeDevices("0.0.200", directory.head())).toHaveLength(2);

    const revokeText = buildRevocationText({
      network: "mainnet",
      account: "0.0.200",
      deviceId: targetId,
      deviceSigningKeyHex: hexOf(targetRaw),
      dirTopic: "0.0.77",
      issuedAt: stamp(new Date()),
      nonce: "77".repeat(16),
    });
    const deviceSig = encodeBase64Url(sibling.privateKey.sign(deviceRevokeSigningBytes(revokeText)));
    const revokeBody = new Uint8Array(encodeKeyRevokeBody({
      v: 1,
      by: "device",
      signerDeviceId: siblingId,
      text: revokeText,
      sig: deviceSig,
    }));
    const revokeEnvelope = encodeBase64Url(
      encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body: revokeBody }),
    );

    await verifyDirectoryBinding({
      directory,
      mirror,
      directoryTopic: "0.0.77",
      account: "0.0.200",
      deviceId: targetId,
      text: targetText,
      sig: signWallet(wallet.privateKey, targetText),
      keyType: "ed25519",
      topicId: "0.0.77",
      sequence: 2,
      consensusTimestamp: `${nowSec}.000000002`,
      status: "revoked",
      revocation: {
        envelope: revokeEnvelope,
        hcs: {
          topicId: "0.0.77",
          sequence: 3,
          consensusTimestamp: `${nowSec}.000000003`,
        },
      },
      activeDevices,
      revoked,
    });

    expect(revoked.has(`0.0.200/${targetId}`)).toBe(true);
    const remaining = await directory.activeDevices("0.0.200", directory.head());
    expect(remaining.map((d) => d.deviceId)).toEqual([siblingId]);
  });

  it("replays out-of-order sequential device-signed revocations [C, A, B] in causal order", async () => {
    const wallet = await ed25519Account();
    const devB = await ed25519Account();
    const devA = await ed25519Account();
    const devC = await ed25519Account();
    const rawB = devB.privateKey.publicKey.toBytesRaw();
    const rawA = devA.privateKey.publicKey.toBytesRaw();
    const rawC = devC.privateKey.publicKey.toBytesRaw();
    const idB = deriveDeviceId(rawB);
    const idA = deriveDeviceId(rawA);
    const idC = deriveDeviceId(rawC);
    const account = "0.0.100100";
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = (n: number) => `${nowSec}.${String(n).padStart(9, "0")}`;

    const bindingEntry = (
      raw: Uint8Array,
      deviceId: string,
      sequence: number,
      inbox: string,
    ): DirectorySnapshotDevice => {
      const text = buildBindingText({
        network: "mainnet",
        account,
        deviceId,
        deviceSigningKeyHex: hexOf(raw),
        inboxTopic: inbox,
        dirTopic: "0.0.77",
        issuedAt: stamp(issued),
        expiresAt: stamp(expires),
        nonce: String(sequence).repeat(32).slice(0, 32),
      });
      return {
        deviceId,
        binding: { text, sig: signWallet(wallet.privateKey, text), keyType: "ed25519" },
        hcs: { topicId: "0.0.77", sequence, consensusTimestamp: ts(sequence) },
        status: "active",
      };
    };
    const revokeBy = (
      signer: Awaited<ReturnType<typeof ed25519Account>>,
      signerId: string,
      targetRaw: Uint8Array,
      targetId: string,
      sequence: number,
    ) => {
      const text = buildRevocationText({
        network: "mainnet",
        account,
        deviceId: targetId,
        deviceSigningKeyHex: hexOf(targetRaw),
        dirTopic: "0.0.77",
        issuedAt: stamp(new Date()),
        nonce: String(sequence).repeat(32).slice(0, 32),
      });
      const body = new Uint8Array(
        encodeKeyRevokeBody({
          v: 1,
          by: "device",
          signerDeviceId: signerId,
          text,
          sig: encodeBase64Url(signer.privateKey.sign(deviceRevokeSigningBytes(text))),
        }),
      );
      return {
        envelope: encodeBase64Url(
          encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body }),
        ),
        hcs: { topicId: "0.0.77", sequence, consensusTimestamp: ts(sequence) },
      };
    };

    const entryB = bindingEntry(rawB, idB, 1, "0.0.81");
    const entryA = bindingEntry(rawA, idA, 2, "0.0.82");
    const entryC = bindingEntry(rawC, idC, 3, "0.0.83");
    const revokedB: DirectorySnapshotDevice = {
      ...entryB,
      status: "revoked",
      revocation: revokeBy(devA, idA, rawB, idB, 10),
    };
    const revokedA: DirectorySnapshotDevice = {
      ...entryA,
      status: "revoked",
      revocation: revokeBy(devC, idC, rawA, idA, 20),
    };
    const mirror = mirrorFor(wallet.keyHex);

    // Fresh client that never saw A, B, or C while active.
    {
      const directory = new LiveDirectory();
      const activeDevices = new Map<string, Set<string>>();
      const revoked = new Set<string>();
      const verified = await applyDirectorySnapshot({
        directory,
        mirror,
        directoryTopic: "0.0.77",
        account,
        devices: [entryC, revokedA, revokedB],
        activeDevices,
        revoked,
      });
      expect(verified.map((b) => b.deviceId)).toEqual([idC]);
      expect(revoked.has(`${account}/${idA}`)).toBe(true);
      expect(revoked.has(`${account}/${idB}`)).toBe(true);
      expect(revoked.has(`${account}/${idC}`)).toBe(false);
      const active = await directory.activeDevices(account, directory.head());
      expect(active.map((d) => d.deviceId)).toEqual([idC]);
    }

    // Client that had A, B, and C active before going offline.
    {
      const directory = new LiveDirectory();
      const activeDevices = new Map<string, Set<string>>();
      const revoked = new Set<string>();
      await applyDirectorySnapshot({
        directory,
        mirror,
        directoryTopic: "0.0.77",
        account,
        devices: [entryB, entryA, entryC],
        activeDevices,
        revoked,
      });
      expect(activeDevices.get(account)?.size).toBe(3);
      await applyDirectorySnapshot({
        directory,
        mirror,
        directoryTopic: "0.0.77",
        account,
        devices: [entryC, revokedA, revokedB],
        activeDevices,
        revoked,
      });
      expect(revoked.has(`${account}/${idA}`)).toBe(true);
      expect(revoked.has(`${account}/${idB}`)).toBe(true);
      expect([...(activeDevices.get(account) ?? [])]).toEqual([idC]);
      const active = await directory.activeDevices(account, directory.head());
      expect(active.map((d) => d.deviceId)).toEqual([idC]);

      // Re-ingesting the same snapshot is idempotent.
      await applyDirectorySnapshot({
        directory,
        mirror,
        directoryTopic: "0.0.77",
        account,
        devices: [revokedB, entryC, revokedA],
        activeDevices,
        revoked,
      });
      expect([...(activeDevices.get(account) ?? [])]).toEqual([idC]);
    }

    // A forged revocation of A (signed by an unrelated key) must not let B stay
    // revoked-by-A? No: B's revocation by A is valid regardless, but A itself
    // must stay active when its own revocation is forged.
    {
      const directory = new LiveDirectory();
      const activeDevices = new Map<string, Set<string>>();
      const revoked = new Set<string>();
      const attacker = await ed25519Account();
      const forgedA: DirectorySnapshotDevice = {
        ...entryA,
        status: "revoked",
        revocation: revokeBy(attacker, idC, rawA, idA, 20),
      };
      await applyDirectorySnapshot({
        directory,
        mirror,
        directoryTopic: "0.0.77",
        account,
        devices: [entryC, forgedA, revokedB],
        activeDevices,
        revoked,
      });
      expect(revoked.has(`${account}/${idB}`)).toBe(true);
      expect(revoked.has(`${account}/${idA}`)).toBe(false);
    }
  });

  it("keeps a revoked device active at directory times before its revocation", async () => {
    const wallet = await ed25519Account();
    const device = await ed25519Account();
    const raw = device.privateKey.publicKey.toBytesRaw();
    const deviceId = deriveDeviceId(raw);
    const account = "0.0.100200";
    const issued = new Date();
    const expires = new Date(issued.getTime() + 24 * 60 * 60 * 1000);
    const nowSec = Math.floor(Date.now() / 1000);
    const ts = (n: number) => `${nowSec}.${String(n).padStart(9, "0")}`;
    const text = buildBindingText({
      network: "mainnet",
      account,
      deviceId,
      deviceSigningKeyHex: hexOf(raw),
      inboxTopic: "0.0.81",
      dirTopic: "0.0.77",
      issuedAt: stamp(issued),
      expiresAt: stamp(expires),
      nonce: "1".repeat(32),
    });
    const revokeText = buildRevocationText({
      network: "mainnet",
      account,
      deviceId,
      deviceSigningKeyHex: hexOf(raw),
      dirTopic: "0.0.77",
      issuedAt: stamp(new Date()),
      nonce: "2".repeat(32),
    });
    const snapshot: DirectorySnapshotDevice = {
      deviceId,
      binding: { text, sig: signWallet(wallet.privateKey, text), keyType: "ed25519" },
      hcs: { topicId: "0.0.77", sequence: 1, consensusTimestamp: ts(1) },
      status: "revoked",
      revocation: {
        envelope: encodeBase64Url(
          encodeEnvelope({
            ver: 1,
            kind: EnvelopeKind.KEY_REVOKE,
            offchain: false,
            body: new Uint8Array(
              encodeKeyRevokeBody({
                v: 1,
                by: "wallet",
                kt: "ed25519",
                text: revokeText,
                sig: signWallet(wallet.privateKey, revokeText),
              }),
            ),
          }),
        ),
        hcs: { topicId: "0.0.77", sequence: 4, consensusTimestamp: ts(4) },
      },
    };
    const directory = new LiveDirectory();
    const activeDevices = new Map<string, Set<string>>();
    const revoked = new Set<string>();
    await applyDirectorySnapshot({
      directory,
      mirror: mirrorFor(wallet.keyHex),
      directoryTopic: "0.0.77",
      account,
      devices: [snapshot],
      activeDevices,
      revoked,
    });
    expect(revoked.has(`${account}/${deviceId}`)).toBe(true);
    expect([...(activeDevices.get(account) ?? [])]).toEqual([]);
    const before = await directory.activeDevices(account, directory.asOfAt(ts(2)));
    expect(before.map((item) => item.deviceId)).toEqual([deviceId]);
    const after = await directory.activeDevices(account, directory.asOfAt(ts(4)));
    expect(after.map((item) => item.deviceId)).toEqual([]);
  });
});
