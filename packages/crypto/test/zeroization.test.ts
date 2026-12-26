import { describe, expect, it, vi } from "vitest";

const captured: { enc: Uint8Array[]; dec: Uint8Array[] } = { enc: [], dec: [] };

vi.mock("ts-mls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ts-mls")>();
  return {
    ...actual,
    encode: (encoder: unknown, value: unknown) => {
      const out = actual.encode(encoder as never, value as never);
      if (encoder === actual.clientStateEncoder) captured.enc.push(out);
      return out;
    },
    decode: (decoder: unknown, bytes: Uint8Array) => {
      if (decoder === actual.clientStateDecoder) captured.dec.push(bytes);
      return actual.decode(decoder as never, bytes);
    },
  };
});

const {
  createSpikeContext,
  exportWrappedState,
  generateDevice,
  importWrappedState,
  loadSuite,
  memoryKeyStore,
  openGroup,
} = await import("../src/index.js");

describe("wrapped state zeroization", () => {
  it("zeroes the encode buffer and leaves the decoded state intact", async () => {
    const suite = await loadSuite();
    const ctx = createSpikeContext(suite);
    const alice = await generateDevice(ctx, "testnet", "0.0.1");
    const state = await openGroup(ctx, alice, false);
    const signingKey = state.signaturePrivateKey;
    const keyHex = Buffer.from(signingKey).toString("hex");
    captured.enc.length = 0;
    const store = memoryKeyStore();
    const wrapped = await exportWrappedState(store, state);
    const encoded = captured.enc.at(-1);
    if (!encoded) throw new Error("encodeState was not called");
    expect(encoded.every((byte) => byte === 0)).toBe(true);
    expect(Buffer.from(wrapped).toString("hex").includes(keyHex)).toBe(false);
    expect(Buffer.from(signingKey).toString("hex")).toBe(keyHex);

    captured.dec.length = 0;
    const restored = await importWrappedState(store);
    const owned = captured.dec.at(-1);
    if (!owned) throw new Error("decodeState was not called");
    expect(owned.some((byte) => byte !== 0)).toBe(true);
    expect(restored.signaturePrivateKey.buffer).toBe(owned.buffer);
    expect(Buffer.from(restored.signaturePrivateKey).toString("hex")).toBe(keyHex);

    const messages: string[] = [];
    const empty = memoryKeyStore();
    await expect(importWrappedState(empty)).rejects.toThrow(/wrapping key missing/);
    try {
      await importWrappedState(empty);
    } catch (error) {
      messages.push(String(error instanceof Error ? (error.stack ?? error.message) : error));
    }
    const bad = memoryKeyStore();
    const wrapKey = await store.getKey("mls-wrap-key");
    if (!wrapKey) throw new Error("wrap key missing");
    await bad.putKey("mls-wrap-key", wrapKey);
    const flipped = new Uint8Array(wrapped);
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
    await bad.put("mls-state", flipped);
    try {
      await importWrappedState(bad);
    } catch (error) {
      messages.push(String(error instanceof Error ? (error.stack ?? error.message) : error));
    }
    const joined = messages.join("\n");
    expect(joined.includes(keyHex)).toBe(false);
    expect(joined.includes(Buffer.from(signingKey).toString("base64"))).toBe(false);
    const material = JSON.stringify(alice, (_key, value) => {
      if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
      if (typeof value === "bigint") return value.toString();
      return value;
    });
    expect(material.includes(keyHex)).toBe(false);
  });
});
