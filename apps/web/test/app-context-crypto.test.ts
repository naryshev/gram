import { describe, expect, it } from "vitest";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256, Aes128Gcm } from "@hpke/core";
import { encodeBase64Url } from "@gram/protocol";
import { openContextEnvelope, allowedContextUrl, type ContextKeyPair } from "../src/lib/app-context-crypto.js";

const te = new TextEncoder();
const b64 = (b: Uint8Array) => encodeBase64Url(b);
const ACCOUNT = "0.0.1234";
const DEVICE = "0123456789abcdef";
const APP = "dapp_" + "a".repeat(32);
const HANDLE = "handleBBBBBBBBBBBBBBBB";
const SUITE = "HPKE-v1-0020-0001-0001";

async function setup() {
  const priv = x25519.utils.randomSecretKey();
  const pub = x25519.getPublicKey(priv);
  const keyId = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", pub)).subarray(0, 16));
  const key: ContextKeyPair = { deviceId: DEVICE, privateKey: priv, keyId };
  const appSk = ed25519.utils.randomSecretKey();
  const appPk = ed25519.getPublicKey(appSk);
  const appKeyId = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", appPk)).subarray(0, 16));
  return { pub, key, appSk, appPk, appKeyId };
}

async function seal(pub: Uint8Array, appSk: Uint8Array, appKeyId: string, keyId: string, context: Record<string, unknown>, revision = 1) {
  const contextJson = JSON.stringify(context);
  const sigInput = ["gram/context/sig/v1", SUITE, "hedera:mainnet", HANDLE, APP, String(revision), "app", appKeyId, contextJson];
  const sig = b64(ed25519.sign(te.encode(JSON.stringify(sigInput)), appSk));
  const inner = te.encode(JSON.stringify({ context, signerType: "app", signerId: appKeyId, sig }));
  const bucket = 1024;
  const padded = new Uint8Array(bucket);
  padded[0] = inner.length >> 8;
  padded[1] = inner.length & 0xff;
  padded.set(inner, 2);
  const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  const recipientPublicKey = await suite.kem.deserializePublicKey(pub as unknown as ArrayBuffer);
  const fields = [HANDLE, APP, String(revision), ACCOUNT, DEVICE, keyId];
  const info = te.encode(JSON.stringify(["gram/context/hpke/v1", "hedera:mainnet", ...fields]));
  const aad = te.encode(JSON.stringify(["gram/context/aad/v1", SUITE, "hedera:mainnet", ...fields]));
  const sealed = await suite.seal({ recipientPublicKey, info: info as unknown as ArrayBuffer }, padded as unknown as ArrayBuffer, aad as unknown as ArrayBuffer);
  return {
    v: 1,
    suite: SUITE,
    account: ACCOUNT,
    deviceId: DEVICE,
    keyId,
    enc: b64(new Uint8Array(sealed.enc)),
    ct: b64(new Uint8Array(sealed.ct)),
  };
}

async function open(sealed: unknown, s: Awaited<ReturnType<typeof setup>>, handle = HANDLE) {
  return openContextEnvelope({
    sealed,
    account: ACCOUNT,
    key: s.key,
    conversationHandle: handle,
    appId: APP,
    revision: 1,
    signers: { appSigningKey: s.appPk, appSigningKeyId: s.appKeyId, deviceKey: async () => null },
  });
}

describe("encrypted conversation context", () => {
  it("opens a valid app-signed context", async () => {
    const s = await setup();
    const sealed = await seal(s.pub, s.appSk, s.appKeyId, s.key.keyId, {
      kind: "listing",
      externalId: "123",
      title: "Listing #123",
      url: "https://hashpop.io/l/123",
    });
    expect(await open(sealed, s)).toEqual({ kind: "listing", title: "Listing #123", url: "https://hashpop.io/l/123" });
  });

  it("rejects decrypted titles with bidi, zero-width or tag characters", async () => {
    const s = await setup();
    for (const title of ["Listing \u202E321", "Listing\u200B", "\u{E0041}Listing", "Listing\u2067"]) {
      const sealed = await seal(s.pub, s.appSk, s.appKeyId, s.key.keyId, { kind: "listing", externalId: "1", title, url: null });
      expect(await open(sealed, s)).toBeNull();
    }
  });

  it("rejects a context bound to another app handle or signed by another key", async () => {
    const s = await setup();
    const sealed = await seal(s.pub, s.appSk, s.appKeyId, s.key.keyId, { kind: "order", externalId: "1", title: "Order 1", url: null });
    expect(await open(sealed, s, "handleCCCCCCCCCCCCCCCC")).toBeNull();
    const other = ed25519.utils.randomSecretKey();
    const forged = await seal(s.pub, other, s.appKeyId, s.key.keyId, { kind: "order", externalId: "1", title: "Order 1", url: null });
    expect(await open(forged, s)).toBeNull();
  });

  it("allows links only on verified domains", () => {
    expect(allowedContextUrl("https://hashpop.io/l/1", ["hashpop.io"])).toBe("https://hashpop.io/l/1");
    expect(allowedContextUrl("https://evil.example/l/1", ["hashpop.io"])).toBeNull();
    expect(allowedContextUrl("https://hashpop.io.evil.example/", ["hashpop.io"])).toBeNull();
    expect(allowedContextUrl("http://hashpop.io/", ["hashpop.io"])).toBeNull();
    expect(allowedContextUrl("https://user@hashpop.io/", ["hashpop.io"])).toBeNull();
  });
});
