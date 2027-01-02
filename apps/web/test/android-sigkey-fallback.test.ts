import { Dhkem } from "@hpke/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore } from "@gram/crypto";
import { decodeBase64Url } from "@gram/protocol";
import { createDevice, loadDevice, saveDevice, signDeviceAuth } from "../src/lib/device-keys.js";
import {
  DEVICE_KEY_SETUP_FAILED_MESSAGE,
  ed25519Support,
  resetCurveSupportForTests,
  x25519Support,
} from "../src/lib/curve-fallback.js";

type Mode = { ed25519?: boolean; x25519?: boolean };

/** Make WebCrypto reject the named curves the way Chrome < 133/137 does. */
function blockCurves(mode: Mode): () => number {
  const subtle = crypto.subtle;
  const original = subtle.generateKey.bind(subtle);
  let blocked = 0;
  vi.spyOn(subtle, "generateKey").mockImplementation(((algorithm: AlgorithmIdentifier, ...rest: unknown[]) => {
    const name = typeof algorithm === "string" ? algorithm : algorithm.name;
    if ((mode.ed25519 && name === "Ed25519") || (mode.x25519 && name === "X25519")) {
      blocked++;
      return Promise.reject(new DOMException("Unrecognized name.", "NotSupportedError"));
    }
    return (original as (...args: unknown[]) => unknown)(algorithm, ...rest);
  }) as typeof subtle.generateKey);
  return () => blocked;
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0) return false;
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCurveSupportForTests();
});

describe("Android signature key fallback", () => {
  it("uses native WebCrypto Ed25519 and X25519 when they are supported", async () => {
    expect(await ed25519Support()).toBe("native");
    expect(await x25519Support()).toBe("native");
    const device = await createDevice("0.0.100");
    expect(device.privatePackage.signaturePrivateKey.length).toBe(48);
  });

  it("probes each native algorithm only once", async () => {
    const blocked = blockCurves({ ed25519: true, x25519: true });
    await ed25519Support();
    await ed25519Support();
    await x25519Support();
    await x25519Support();
    const afterFirstRound = blocked();
    await createDevice("0.0.150");
    await createDevice("0.0.151");
    // Later device creations reuse the cached probe results.
    expect(blocked()).toBe(afterFirstRound);
    expect(afterFirstRound).toBeGreaterThan(0);
  });

  it("falls back when Ed25519 generateKey throws, and persists the key encrypted", async () => {
    blockCurves({ ed25519: true });
    const store = memoryKeyStore();
    const device = await createDevice("0.0.200");
    expect(await ed25519Support()).toBe("fallback");
    expect(await x25519Support()).toBe("native");
    // Same stored format as the native path: 48-byte PKCS8 Ed25519 private key.
    expect(device.privatePackage.signaturePrivateKey.length).toBe(48);
    expect(device.material.publicPackage.leafNode.signaturePublicKey.length).toBe(32);

    await saveDevice(store, device);
    const wrapped = await store.get("device-secret");
    expect(wrapped).toBeDefined();
    const priv = device.privatePackage.signaturePrivateKey;
    expect(contains(wrapped!, priv)).toBe(false);
    expect(contains(wrapped!, priv.subarray(16))).toBe(false);
    expect(contains(wrapped!, device.privatePackage.initPrivateKey)).toBe(false);
    const wrapKey = await store.getKey("mls-wrap-key");
    expect(wrapKey?.extractable).toBe(false);
    expect(wrapKey?.algorithm.name).toBe("AES-GCM");

    // Reload restores the same device and it can still sign.
    const loaded = await loadDevice(store, "0.0.200");
    expect(loaded?.material.deviceId).toBe(device.material.deviceId);
    const sig = decodeBase64Url(await signDeviceAuth(loaded!, "gram auth"));
    expect(sig?.length).toBe(64);
    const ok = await loaded!.suite.signature.verify(
      loaded!.material.publicPackage.leafNode.signaturePublicKey,
      new TextEncoder().encode("gram auth"),
      sig!,
    );
    expect(ok).toBe(true);
  });

  it("falls back for both Ed25519 and X25519 (Chrome < 133)", async () => {
    blockCurves({ ed25519: true, x25519: true });
    const store = memoryKeyStore();
    const device = await createDevice("0.0.300");
    expect(device.privatePackage.initPrivateKey.length).toBe(32);
    expect(device.material.publicPackage.initKey.length).toBe(32);
    await saveDevice(store, device);
    const loaded = await loadDevice(store, "0.0.300");
    expect(loaded?.material.deviceId).toBe(device.material.deviceId);
    expect([...(loaded?.privatePackage.hpkePrivateKey ?? [])]).toEqual([...device.privatePackage.hpkePrivateKey]);
  });

  it("native and fallback keys produce mutually verifiable signatures in the same format", async () => {
    const native = await createDevice("0.0.400");
    const nativeSig = decodeBase64Url(await signDeviceAuth(native, "cross check"))!;
    vi.restoreAllMocks();
    resetCurveSupportForTests();
    blockCurves({ ed25519: true, x25519: true });
    const fallback = await createDevice("0.0.400");
    const fallbackSig = decodeBase64Url(await signDeviceAuth(fallback, "cross check"))!;
    const message = new TextEncoder().encode("cross check");

    expect(native.privatePackage.signaturePrivateKey.length).toBe(fallback.privatePackage.signaturePrivateKey.length);
    expect([...native.privatePackage.signaturePrivateKey.subarray(0, 16)]).toEqual([
      ...fallback.privatePackage.signaturePrivateKey.subarray(0, 16),
    ]);
    expect(nativeSig.length).toBe(64);
    expect(fallbackSig.length).toBe(64);

    const nativePub = native.material.publicPackage.leafNode.signaturePublicKey;
    const fallbackPub = fallback.material.publicPackage.leafNode.signaturePublicKey;
    // Native suite verifies the fallback signature and vice versa.
    expect(await native.suite.signature.verify(fallbackPub, message, fallbackSig)).toBe(true);
    expect(await fallback.suite.signature.verify(nativePub, message, nativeSig)).toBe(true);
    expect(await native.suite.signature.verify(fallbackPub, message, nativeSig)).toBe(false);
    // Fallback can sign with a native-format key and native verifies it.
    const resigned = await fallback.suite.signature.sign(native.privatePackage.signaturePrivateKey, message);
    expect(await native.suite.signature.verify(nativePub, message, resigned)).toBe(true);
    // KeyPackages are self-signed in the same format.
    expect(native.material.publicPackage.signature.length).toBe(fallback.material.publicPackage.signature.length);
  });

  it("JS X25519 HPKE interoperates with native X25519 HPKE", async () => {
    const native = await createDevice("0.0.500");
    const nativeHpke = native.suite.hpke;
    blockCurves({ x25519: true });
    resetCurveSupportForTests();
    const fallback = await createDevice("0.0.500");
    expect(await x25519Support()).toBe("fallback");
    const jsHpke = fallback.suite.hpke;
    expect(jsHpke).not.toBe(nativeHpke);
    // Restore native X25519 so the native peer can seal; the fallback suite stays JS.
    vi.restoreAllMocks();
    const info = new TextEncoder().encode("info");
    const plain = new TextEncoder().encode("secret payload");



    const sealedByJs = await jsHpke.seal(
      await jsHpke.importPublicKey(native.material.publicPackage.leafNode.hpkePublicKey),
      plain,
      info,
    );
    const openedByNative = await nativeHpke.open(
      await nativeHpke.importPrivateKey(native.privatePackage.hpkePrivateKey),
      sealedByJs.enc,
      sealedByJs.ct,
      info,
    );
    expect(new TextDecoder().decode(openedByNative)).toBe("secret payload");

    const sealedByNative = await nativeHpke.seal(
      await nativeHpke.importPublicKey(fallback.material.publicPackage.leafNode.hpkePublicKey),
      plain,
      info,
    );
    const openedByJs = await jsHpke.open(
      await jsHpke.importPrivateKey(fallback.privatePackage.hpkePrivateKey),
      sealedByNative.enc,
      sealedByNative.ct,
      info,
    );
    expect(new TextDecoder().decode(openedByJs)).toBe("secret payload");

    // The JS KEM previously defaulted its sizes to 0. Observe the shared secrets
    // produced by the fallback suite itself, and seal its own ciphertext.
    const sharedSecretLengths: number[] = [];
    const dhkem = Dhkem.prototype as unknown as {
      _generateSharedSecret(this: unknown, dh: Uint8Array, context: Uint8Array): Promise<ArrayBuffer | Uint8Array>;
    };
    const originalSharedSecret = dhkem._generateSharedSecret;
    const sharedSpy = vi.spyOn(dhkem, "_generateSharedSecret").mockImplementation(async function (
      this: unknown,
      dh: Uint8Array,
      context: Uint8Array,
    ) {
      const secret = await originalSharedSecret.call(this, dh, context);
      sharedSecretLengths.push(secret.byteLength);
      return secret;
    });
    const sealedByFallback = await jsHpke.seal(
      await jsHpke.importPublicKey(fallback.material.publicPackage.leafNode.hpkePublicKey),
      plain,
      info,
    );
    const correctRecipient = await jsHpke.open(
      await jsHpke.importPrivateKey(fallback.privatePackage.hpkePrivateKey),
      sealedByFallback.enc,
      sealedByFallback.ct,
      info,
    );
    expect(new TextDecoder().decode(correctRecipient)).toBe("secret payload");
    expect(sharedSecretLengths).toEqual([32, 32]);
    expect(sealedByFallback.enc.length).toBe(32);
    await expect(
      jsHpke.open(
        await jsHpke.importPrivateKey(native.privatePackage.hpkePrivateKey),
        sealedByFallback.enc,
        sealedByFallback.ct,
        info,
      ),
    ).rejects.toThrow();
    expect(sharedSecretLengths).toEqual([32, 32, 32]);
    sharedSpy.mockRestore();

    // A different recipient key must not open the ciphertext.
    await expect(
      jsHpke.open(
        await jsHpke.importPrivateKey(fallback.privatePackage.initPrivateKey),
        sealedByNative.enc,
        sealedByNative.ct,
        info,
      ),
    ).rejects.toThrow();

    const ikm = crypto.getRandomValues(new Uint8Array(32));
    const a = await nativeHpke.deriveKeyPair(ikm);
    const b = await jsHpke.deriveKeyPair(ikm);
    expect([...(await nativeHpke.exportPublicKey(a.publicKey))]).toEqual([
      ...(await jsHpke.exportPublicKey(b.publicKey)),
    ]);
    expect([...(await nativeHpke.exportPrivateKey(a.privateKey))]).toEqual([
      ...(await jsHpke.exportPrivateKey(b.privateKey)),
    ]);
  });

  it("rethrows the real error in dev builds", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = new Error("Signature key generation failed");
    const { deviceKeySetupError } = await import("../src/lib/curve-fallback.js");
    expect(import.meta.env.DEV).toBe(true);
    expect(deviceKeySetupError(real)).toBe(real);
    expect(spy).toHaveBeenCalled();
    expect(DEVICE_KEY_SETUP_FAILED_MESSAGE).not.toMatch(/Signature|NotSupported/);
  });
});
