import { afterEach, describe, expect, it, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { loadSuite } from "@gram/crypto";
import { encode, mlsMessageEncoder, protocolVersions, wireformats } from "ts-mls";
import {
  ed25519Support,
  isSmallOrderEd25519Key,
  nobleEd25519Signature,
  resetCurveSupportForTests,
  withCurveFallbacks,
  x25519Support,
} from "../src/lib/curve-fallback.js";
import { createDevice, decodeKeyPackageBytes } from "../src/lib/device-keys.js";

const hex = (s: string) =>
  Uint8Array.from((s.match(/../g) ?? []).map((b) => parseInt(b, 16)));

function block(algorithmName?: string) {
  const subtle = crypto.subtle;
  const original = subtle.generateKey.bind(subtle);
  return vi.spyOn(subtle, "generateKey").mockImplementation(((algorithm: AlgorithmIdentifier, ...rest: unknown[]) => {
    const name = typeof algorithm === "string" ? algorithm : algorithm.name;
    if (algorithmName === "all" || name === algorithmName) {
      return Promise.reject(new DOMException("Unrecognized name.", "NotSupportedError"));
    }
    return (original as (...args: unknown[]) => unknown)(algorithm, ...rest);
  }) as typeof subtle.generateKey);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCurveSupportForTests();
});

describe("curve probes", () => {
  const probes = [
    ["Ed25519", ed25519Support],
    ["X25519", x25519Support],
  ] as const;

  for (const [name, probe] of probes) {
    it.each([
      new DOMException("transient", "OperationError"),
      new DOMException("bad access", "InvalidAccessError"),
      new TypeError("bad type"),
      new Error("plain error"),
    ])(name + " surfaces %s without caching and probes again", async (error) => {
      resetCurveSupportForTests();
      const spy = vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(error);
      await expect(probe()).rejects.toBe(error);
      expect(await probe()).toBe("native");
      const calls = spy.mock.calls.length;
      expect(calls).toBe(name === "X25519" ? 3 : 2);
      expect(await probe()).toBe("native");
      expect(spy.mock.calls.length).toBe(calls);
    });

    it(name + " falls back for NotSupportedError", async () => {
      block(name);
      expect(await probe()).toBe("fallback");
    });

    it(name + " falls back when crypto.subtle is missing", async () => {
      vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
      expect(await probe()).toBe("fallback");
    });

    it(name + " falls back when native key generation is missing", async () => {
      vi.stubGlobal("crypto", { subtle: {} });
      expect(await probe()).toBe("fallback");
    });
  }

  it("does not cache a failed Ed25519 self-test", async () => {
    const spy = vi.spyOn(crypto.subtle, "verify").mockResolvedValueOnce(false);
    await expect(ed25519Support()).rejects.toThrow("Ed25519 self-test failed");
    expect(await ed25519Support()).toBe("native");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("does not build a suite when a probe fails unexpectedly", async () => {
    const suite = await loadSuite();
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValueOnce(
      new DOMException("transient", "OperationError"),
    );
    await expect(withCurveFallbacks(suite)).rejects.toThrow("transient");
    expect(await ed25519Support()).toBe("native");
  });
});

const identity = "0100000000000000000000000000000000000000000000000000000000000000";
const smallOrder = [
  identity,
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
];

// RFC 8032 section 7.1, tests 1-3.
const vectors = [
  [
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
    "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
    "",
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  ],
  [
    "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
    "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
    "72",
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  ],
  [
    "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
    "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
    "af82",
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  ],
] as const;

describe("Ed25519 public key validation", () => {
  it.each(["native", "fallback"] as const)("%s rejects all eight small-order keys", async (mode) => {
    if (mode === "fallback") block("Ed25519");
    const raw = await loadSuite();
    const suite = await withCurveFallbacks(raw);
    expect(await ed25519Support()).toBe(mode);
    const message = hex("72");
    const identitySignature = new Uint8Array(64);
    identitySignature[0] = 1;

    // Simulate Chrome, which accepts some of these signatures natively.
    const permissive = { ...raw, signature: { ...raw.signature, verify: vi.fn(async () => true) } };
    const guarded = await withCurveFallbacks(permissive);

    expect(new Set(smallOrder).size).toBe(8);
    for (const key of smallOrder) {
      const publicKey = hex(key);
      expect(ed25519.Point.fromBytes(publicKey).isSmallOrder(), key).toBe(true);
      expect(isSmallOrderEd25519Key(publicKey), key).toBe(true);
      for (const signature of [new Uint8Array(64), identitySignature]) {
        expect(await suite.signature.verify(publicKey, message, signature), key).toBe(false);
        expect(await guarded.signature.verify(publicKey, message, signature), key).toBe(false);
        expect(await nobleEd25519Signature().verify(publicKey, message, signature), key).toBe(false);
      }
    }
    expect(permissive.signature.verify).not.toHaveBeenCalled();
  });

  it.each(["native", "fallback"] as const)("%s verifies RFC 8032 vectors", async (mode) => {
    if (mode === "fallback") block("Ed25519");
    const suite = await withCurveFallbacks(await loadSuite());
    expect(await ed25519Support()).toBe(mode);
    for (const [sk, pk, msg, sig] of vectors) {
      expect(isSmallOrderEd25519Key(hex(pk))).toBe(false);
      expect(await suite.signature.verify(hex(pk), hex(msg), hex(sig))).toBe(true);
      const privateKey = new Uint8Array(48);
      privateKey.set(hex("302e020100300506032b657004220420"));
      privateKey.set(hex(sk), 16);
      const signed = await suite.signature.sign(privateKey, hex(msg));
      expect([...signed]).toEqual([...hex(sig)]);
    }
  });

  it("rejects non-canonical encodings of small-order keys", () => {
    // y = p and y = p + 1 encode the order-4 point at y = 0 and the identity.
    for (const last of [0xed, 0xee]) {
      const key = new Uint8Array(32).fill(0xff);
      key[0] = last;
      key[31] = 0x7f;
      expect(isSmallOrderEd25519Key(key)).toBe(true);
    }
  });

  it("rejects an imported KeyPackage with a small-order signature key", async () => {
    const device = await createDevice("0.0.600");
    const original = device.material.publicPackage;
    const pack = (keyPackage: typeof original) =>
      encode(mlsMessageEncoder, {
        wireformat: wireformats.mls_key_package,
        version: protocolVersions.mls10,
        keyPackage,
      });
    expect(decodeKeyPackageBytes(pack(original)).leafNode.signaturePublicKey).toEqual(
      original.leafNode.signaturePublicKey,
    );
    for (const key of smallOrder) {
      const modified = {
        ...original,
        leafNode: { ...original.leafNode, signaturePublicKey: hex(key) },
      };
      expect(() => decodeKeyPackageBytes(pack(modified)), key).toThrow(/small-order/);
    }
  });
});
