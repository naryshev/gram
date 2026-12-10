import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultCredentialTypes } from "ts-mls";
import {
  createSpikeContext,
  decodeState,
  encodeState,
  exportWrappedState,
  generateDevice,
  importWrappedState,
  loadSuite,
  memoryKeyStore,
  openGroup,
  parseGramIdentity,
} from "../src/index.js";

const DEVICE = "139e3940e64b5491";

describe("authService binds the key to one (account, device-id)", () => {
  it("rejects an int64 overflow in the identity and a key presented as another device", async () => {
    expect(parseGramIdentity(`hedera:testnet:0.0.9223372036854775807/dev:${DEVICE}`)).toEqual({
      network: "testnet",
      account: "0.0.9223372036854775807",
      deviceId: DEVICE,
    });
    expect(parseGramIdentity(`hedera:testnet:0.0.9223372036854775808/dev:${DEVICE}`)).toBeNull();
    expect(parseGramIdentity(`hedera:testnet:0.0.${"9".repeat(20)}/dev:${DEVICE}`)).toBeNull();
    expect(parseGramIdentity(`hedera:testnet:0.0.1/dev:${DEVICE.slice(0, 15)}`)).toBeNull();

    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "0.0.1", DEVICE);
    const ok = await ctx.authService.validateCredentialBatch([
      [
        {
          credential: alice.publicPackage.leafNode.credential,
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(ok.kind).toBe("ok");

    const mismatch = await ctx.authService.validateCredentialBatch([
      [
        {
          credential: {
            credentialType: defaultCredentialTypes.basic,
            identity: new TextEncoder().encode(`hedera:testnet:0.0.2/dev:${DEVICE}`),
          },
          signaturePublicKey: alice.publicPackage.leafNode.signaturePublicKey,
        },
      ],
    ]);
    expect(mismatch.kind).toBe("error");
  });
});

describe("KeyStore wrapped state", () => {
  it("round-trips through a reload and does not store the raw client state", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "0.0.1", DEVICE);
    const state = await openGroup(ctx, alice, false);
    const raw = encodeState(state);
    const store = memoryKeyStore();
    const wrapped = await exportWrappedState(store, state);
    expect(wrapped).not.toEqual(raw);
    expect(contains(wrapped, raw.subarray(0, 64))).toBe(false);
    expect(() => decodeState(wrapped)).toThrow();

    const restored = await importWrappedState(store);
    expect(encodeState(restored)).toEqual(raw);

    const reloaded = memoryKeyStore();
    const wrapKey = await store.get("wrap-key");
    const saved = await store.get("mls-state");
    if (!wrapKey || !saved) throw new Error("store missing wrap");
    await reloaded.put("wrap-key", wrapKey);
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
      expect(text.includes("console.log"), name).toBe(false);
    }
  });
});

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let same = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}
