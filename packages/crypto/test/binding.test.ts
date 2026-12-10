import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultCredentialTypes } from "ts-mls";
import { deriveDeviceId } from "@gram/protocol";
import {
  authServiceFor,
  createSpikeContext,
  generateDevice,
  loadSuite,
  memoryKeyStore,
  openGroup,
  parseGramIdentity,
  revokeDevice,
} from "../src/index.js";
import { exportWrappedState, importWrappedState } from "../src/keystore.js";
import { decodeState, encodeState } from "../src/mls-spike.js";

describe("authService", () => {
  it("requires deriveDeviceId, the network, and the directory sequence", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    expect(alice.deviceId).toBe(deriveDeviceId(alice.publicPackage.leafNode.signaturePublicKey));
    expect(
      parseGramIdentity(`hedera:testnet:0.0.9223372036854775808/dev:${alice.deviceId}`),
    ).toBeNull();
    expect(
      parseGramIdentity(`hedera:testnet:0.0.${"9".repeat(20)}/dev:${alice.deviceId}`),
    ).toBeNull();

    const asOf = ctx.directory.head();
    const auth = authServiceFor(ctx, asOf);
    const ok = await auth.validateCredentialBatch([
      [
        {
          credential: alice.publicPackage.leafNode.credential,
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(ok.kind).toBe("ok");

    const otherNetwork = await auth.validateCredentialBatch([
      [
        {
          credential: {
            credentialType: defaultCredentialTypes.basic,
            identity: new TextEncoder().encode(`hedera:mainnet:0.0.1/dev:${alice.deviceId}`),
          },
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(otherNetwork.kind).toBe("error");

    const changed = await auth.validateCredentialBatch([
      [
        {
          credential: {
            credentialType: defaultCredentialTypes.basic,
            identity: new TextEncoder().encode(`hedera:testnet:0.0.2/dev:${alice.deviceId}`),
          },
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
          oldCredential: {
            credential: alice.publicPackage.leafNode.credential,
            signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
          },
        },
      ],
    ]);
    expect(changed.kind).toBe("error");
    expect(() =>
      ctx.directory.bind({
        network: "mainnet",
        account: alice.account,
        deviceId: alice.deviceId,
        signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
      }),
    ).toThrow(/already bound/);

    const boundAt = ctx.directory.head();
    const sentAt = ctx.directory.timestampOf(boundAt);
    revokeDevice(ctx, alice);
    const revoked = await authServiceFor(ctx, ctx.directory.head()).validateCredentialBatch([
      [
        {
          credential: alice.publicPackage.leafNode.credential,
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(revoked.kind).toBe("error");
    const stillActive = await authServiceFor(
      ctx,
      ctx.directory.asOfAt(sentAt),
    ).validateCredentialBatch([
      [
        {
          credential: alice.publicPackage.leafNode.credential,
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(stillActive.kind).toBe("ok");
  });
});

describe("KeyStore wrapped state", () => {
  it("round-trips a non-extractable key and does not store raw state", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    const raw = encodeState(state);
    const store = memoryKeyStore();
    const wrapped = await exportWrappedState(store, state);
    expect(wrapped[0]).toBe(0x01);
    expect(wrapped).not.toEqual(raw);
    expect(() => decodeState(wrapped)).toThrow();
    const key = await store.getKey("mls-wrap-key");
    if (!key) throw new Error("missing wrap key");
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();

    const restored = await importWrappedState(store);
    expect(encodeState(restored)).toEqual(raw);

    const reloaded = memoryKeyStore();
    await expect(importWrappedState(reloaded)).rejects.toThrow(/wrapping key missing/);
    const saved = await store.get("mls-state");
    if (!saved) throw new Error("missing state");
    await reloaded.putKey("mls-wrap-key", key);
    await reloaded.put("mls-state", saved);
    expect(encodeState(await importWrappedState(reloaded))).toEqual(raw);
  });

  it("does not mention localStorage in the crypto sources", () => {
    const files = readdirSync(new URL("../src", import.meta.url)).filter((name) =>
      name.endsWith(".ts"),
    );
    for (const name of files) {
      const text = readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
      expect(text.includes("localStorage"), name).toBe(false);
    }
  });
});
