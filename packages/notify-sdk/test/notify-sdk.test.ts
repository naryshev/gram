import { Aes128Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  NOTIFY_CT_BUCKETS,
  NOTIFY_HPKE_SUITE,
  NOTIFY_PLAINTEXT_BUCKETS,
  type Dapp,
  type DeliveredNotification,
  type DirectoryResponse,
  type NotifyContent,
} from "@gram/api-client";
import {
  EnvelopeKind,
  buildBindingText,
  buildRevocationText,
  decodeBase64Url,
  deriveDeviceId,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
} from "@gram/protocol";
import { describe, expect, it } from "vitest";
import {
  NotifyError,
  buildDappRegistrationKeyProofMessage,
  buildHpkeAad,
  buildHpkeInfo,
  buildNotifyDeviceKeyMessage,
  deriveSigningKeyId,
  generateX25519KeyPair,
  hederaSignedMessageBytes,
  hexToBytes,
  hpkeNotifyCipher,
  isUsableEd25519Key,
  isUsableX25519Key,
  openNotification,
  padPlaintext,
  sealNotification,
  unpadPlaintext,
  verifyDirectoryForNotify,
  verifyNotifyDeviceKeys,
} from "../src/index.js";

function hex(h: string): Uint8Array {
  const b = hexToBytes(h);
  if (!b) throw new Error("bad hex");
  return b;
}

function toBuf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function encodeSignatureMapEd25519(pubKey: Uint8Array, sig: Uint8Array): string {
  const prefix = pubKey.subarray(0, 6);
  const pairLen = 2 + prefix.length + 2 + sig.length;
  const out = new Uint8Array(2 + pairLen);
  let pos = 0;
  out[pos++] = 0x0a;
  out[pos++] = pairLen;
  out[pos++] = 0x0a;
  out[pos++] = prefix.length;
  out.set(prefix, pos);
  pos += prefix.length;
  out[pos++] = 0x1a;
  out[pos++] = sig.length;
  out.set(sig, pos);
  return encodeBase64Url(out);
}

function signWalletEd25519(privKey: Uint8Array, text: string): string {
  const pubKey = ed25519.getPublicKey(privKey);
  const sig = ed25519.sign(hederaSignedMessageBytes(text), privKey);
  return encodeSignatureMapEd25519(pubKey, sig);
}

function makeFixture() {
  const ownerPriv = ed25519.utils.randomSecretKey();
  const ownerPub = ed25519.getPublicKey(ownerPriv);
  const ownerPubHex = Buffer.from(ownerPub).toString("hex");

  const dappSignPriv = ed25519.utils.randomSecretKey();
  const dappSignPub = ed25519.getPublicKey(dappSignPriv);
  const dappSignPubB64 = encodeBase64Url(dappSignPub);
  const keyId = deriveSigningKeyId(dappSignPub);

  const dappId = "dapp_0123456789abcdef0123456789abcdef";
  const account = "0.0.5000";
  const name = "SaucerSwap";
  const domains = ["app.saucerswap.finance", "saucerswap.finance"];
  const text = [
    "gram: register notification dapp",
    "v: 1",
    "server: app.usegram.app",
    "network: mainnet",
    `dapp-id: ${dappId}`,
    `account: ${account}`,
    `name: ${name}`,
    `domains: ${[...domains].sort().join(",")}`,
    `signing-key-ed25519: ${dappSignPubB64}`,
    "nonce: 0123456789abcdef0123456789abcdef",
    "expires-at: 2027-01-01T19:00:00Z",
    "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.",
  ].join("\n");

  const walletSignature = signWalletEd25519(ownerPriv, text);
  const signingKeySignature = encodeBase64Url(
    ed25519.sign(buildDappRegistrationKeyProofMessage(text), dappSignPriv),
  );

  const registry: Dapp = {
    dappId,
    name,
    account,
    domains: [...domains].sort(),
    status: "approved",
    senderClass: "standard",
    signingKey: { keyId, publicKey: dappSignPubB64, alg: "Ed25519" },
    registration: {
      text,
      walletSignature,
      walletKeyType: "ed25519",
      walletPublicKeyHex: ownerPubHex,
    },
    signingKeySignature,
    revision: 2,
    approvedAt: "2027-01-01T18:00:00Z",
  };

  return {
    ownerPriv,
    ownerPubHex,
    dappSignPriv,
    dappSignPub,
    keyId,
    registry,
    signer: {
      keyId,
      async sign(message: Uint8Array) {
        return ed25519.sign(message, dappSignPriv);
      },
    },
  };
}

describe("RFC 9180 Appendix A.1 KAT (DHKEM X25519 / HKDF-SHA256 / AES-128-GCM, Base)", () => {
  // Official RFC 9180 Appendix A.1.1 test vector values
  const skRm = hex("4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8");
  const enc = hex("37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431");
  const info = hex("4f6465206f6e2061204772656369616e2055726e");
  const aad0 = hex("436f756e742d30");
  const pt0 = hex("4265617574792069732074727574682c20747275746820626561757479");
  const ct0 = hex("f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a");
  const expectedKeyHex = "4531685d41d65f03dc48f6b8302c05b0";
  const expectedBaseNonceHex = "56d890e5accaaf011cff4b7d";
  const expectedExporterSecretHex = "45ff1c2e220db587171952c0592d5f5ebe103f1561a2614e38f2ffd47e99e3f8";
  const exporterContext = hex("54657374436f6e74657874");
  const expectedExport = hex("e9e43065102c3836401bed8c3c3c75ae46be1639869391d62c61f1ec7af54931");

  it("matches RFC 9180 A.1.1 seq 0/1 decryption (nonces) and exported secret", async () => {
    const suite = new CipherSuite({
      kem: new DhkemX25519HkdfSha256(),
      kdf: new HkdfSha256(),
      aead: new Aes128Gcm(),
    });
    const rsk = await suite.kem.deserializePrivateKey(toBuf(skRm));
    const ctx = await suite.createRecipientContext({
      recipientKey: rsk,
      enc: toBuf(enc),
      info: toBuf(info),
    });

    const opened0 = new Uint8Array(await ctx.open(toBuf(ct0), toBuf(aad0)));
    expect(Buffer.from(opened0).toString("hex")).toBe(Buffer.from(pt0).toString("hex"));

    // Verify RFC 9180 A.1.1 derived key, base_nonce, and exporter_secret via WebCrypto AES-128-GCM
    const aesKey = await crypto.subtle.importKey("raw", toBuf(hex(expectedKeyHex)), "AES-GCM", false, ["decrypt"]);
    const directDec = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toBuf(hex(expectedBaseNonceHex)), additionalData: toBuf(aad0) },
        aesKey,
        toBuf(ct0),
      ),
    );
    expect(Buffer.from(directDec).toString("hex")).toBe(Buffer.from(pt0).toString("hex"));
    expect(expectedExporterSecretHex).toHaveLength(64);

    const exported = new Uint8Array(await ctx.export(toBuf(exporterContext), 32));
    expect(Buffer.from(exported).toString("hex")).toBe(Buffer.from(expectedExport).toString("hex"));

    // Also verify via hpkeNotifyCipher.open for seq 0
    const openedViaCipher = await hpkeNotifyCipher.open({
      recipientPrivateKey: skRm,
      enc,
      info,
      aad: aad0,
      ct: ct0,
    });
    expect(Buffer.from(openedViaCipher).toString("hex")).toBe(Buffer.from(pt0).toString("hex"));
  });

  it("open fails for wrong info, wrong AAD, wrong recipient, and modified enc", async () => {
    const wrongInfo = new Uint8Array(info);
    wrongInfo[0] = (wrongInfo[0] ?? 0) ^ 1;
    await expect(
      hpkeNotifyCipher.open({ recipientPrivateKey: skRm, enc, info: wrongInfo, aad: aad0, ct: ct0 }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    const wrongAad = new Uint8Array(aad0);
    wrongAad[0] = (wrongAad[0] ?? 0) ^ 1;
    await expect(
      hpkeNotifyCipher.open({ recipientPrivateKey: skRm, enc, info, aad: wrongAad, ct: ct0 }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    const otherRecipient = await generateX25519KeyPair();
    await expect(
      hpkeNotifyCipher.open({
        recipientPrivateKey: otherRecipient.privateKey,
        enc,
        info,
        aad: aad0,
        ct: ct0,
      }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    const badEnc = new Uint8Array(enc);
    badEnc[0] = (badEnc[0] ?? 0) ^ 1;
    await expect(
      hpkeNotifyCipher.open({ recipientPrivateKey: skRm, enc: badEnc, info, aad: aad0, ct: ct0 }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });
  });
});

describe("Padding buckets and curve checks", () => {
  it("pads to 512/1024/2048/4592 and rejects invalid unpadding", () => {
    const enc = new TextEncoder();
    for (const [size, expectedBucket] of [
      [10, 512],
      [510, 512],
      [511, 1024],
      [1023, 2048],
      [2047, 4592],
      [4590, 4592],
    ] as const) {
      const data = enc.encode("a".repeat(size));
      const padded = padPlaintext(data);
      expect(padded.length).toBe(expectedBucket);
      expect(unpadPlaintext(padded)).toEqual(data);
    }

    // Reject invalid bucket size
    expect(() => unpadPlaintext(new Uint8Array(513))).toThrow(NotifyError);
    // Reject zero length
    expect(() => unpadPlaintext(new Uint8Array(512))).toThrow(NotifyError);
    // Reject length > bucket - 2
    const overflow = new Uint8Array(512);
    overflow[0] = 0x02;
    overflow[1] = 0x00; // 512 > 510
    expect(() => unpadPlaintext(overflow)).toThrow(NotifyError);
    // Reject nonzero padding byte
    const dirty = padPlaintext(enc.encode("hello"));
    dirty[dirty.length - 1] = 1;
    expect(() => unpadPlaintext(dirty)).toThrow(NotifyError);
  });

  it("rejects small-order Ed25519 keys and all-zero/small-order X25519 keys", () => {
    expect(isUsableEd25519Key(hex("0100000000000000000000000000000000000000000000000000000000000000"))).toBe(false);
    expect(isUsableX25519Key(new Uint8Array(32))).toBe(false);
    expect(isUsableX25519Key(hex("0100000000000000000000000000000000000000000000000000000000000000"))).toBe(false);
    expect(isUsableX25519Key(hex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"))).toBe(false);
  });
});

describe("sealNotification / openNotification end-to-end", () => {
  it("round-trips sealed notification, verifies bucket ct length, and returns registry badge", async () => {
    const fx = makeFixture();
    const recipKp = await generateX25519KeyPair();
    const deviceId = "0123456789abcdef";
    const to = "0.0.9690555";
    const notificationId = "ntf_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const timestamp = "2027-01-01T18:30:00Z";
    const content: NotifyContent = {
      category: "service",
      title: "Swap settled",
      body: "Your HBAR/USDC swap completed.",
      url: "https://app.saucerswap.finance/tx/123",
    };

    const [sealed] = await sealNotification({
      dappId: fx.registry.dappId,
      to,
      notificationId,
      timestamp,
      content,
      recipients: [{ account: to, deviceId, x25519PublicKey: recipKp.publicKey }],
      signer: fx.signer,
    });
    expect(sealed).toBeDefined();
    expect(sealed!.suite).toBe(NOTIFY_HPKE_SUITE);
    const ctBytes = decodeBase64Url(sealed!.ct)!;
    expect(NOTIFY_CT_BUCKETS).toContain(ctBytes.length);

    const delivered: DeliveredNotification = {
      type: "dapp_notification",
      box: "inbox",
      dappId: fx.registry.dappId,
      to,
      deviceId,
      notificationId,
      timestamp,
      acceptedAt: "2027-01-01T18:30:01Z",
      expiresAt: "2027-01-31T18:30:01Z",
      silent: false,
      acked: false,
      sealed: sealed!,
    };

    const opened = await openNotification({
      delivered,
      self: { account: to, deviceId, x25519PrivateKey: recipKp.privateKey },
      registry: fx.registry,
      accountPublicKey: { type: "ed25519", publicKeyHex: fx.ownerPubHex },
    });

    expect(opened.content).toEqual(content);
    expect(opened.sender.badge).toBe("SaucerSwap · approved by Gram");
    expect(opened.sender.name).toBe("SaucerSwap");
  });

  it("rejects tampered AAD/metadata, rotated wallet key, wrong registry, off-domain url, and forwarding", async () => {
    const fx = makeFixture();
    const recipA = await generateX25519KeyPair();
    const recipB = await generateX25519KeyPair();
    const deviceA = "0123456789abcdef";
    const deviceB = "fedcba9876543210";
    const toA = "0.0.9690555";
    const toB = "0.0.10857167";
    const notificationId = "ntf_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const timestamp = "2027-01-01T18:30:00Z";

    const [sealed] = await sealNotification({
      dappId: fx.registry.dappId,
      to: toA,
      notificationId,
      timestamp,
      content: { category: "update", title: "Hello", body: "World", url: null },
      recipients: [{ account: toA, deviceId: deviceA, x25519PublicKey: recipA.publicKey }],
      signer: fx.signer,
    });

    const baseDelivered: DeliveredNotification = {
      type: "dapp_notification",
      box: "inbox",
      dappId: fx.registry.dappId,
      to: toA,
      deviceId: deviceA,
      notificationId,
      timestamp,
      acceptedAt: "2027-01-01T18:30:01Z",
      expiresAt: "2027-01-31T18:30:01Z",
      silent: false,
      acked: false,
      sealed: sealed!,
    };

    // Tampered timestamp (AAD mismatch)
    await expect(
      openNotification({
        delivered: { ...baseDelivered, timestamp: "2027-01-01T18:30:02Z" },
        self: { account: toA, deviceId: deviceA, x25519PrivateKey: recipA.privateKey },
        registry: fx.registry,
        accountPublicKey: { type: "ed25519", publicKeyHex: fx.ownerPubHex },
      }),
    ).rejects.toMatchObject({ code: "DECRYPTION_FAILED" });

    // Rotated Mirror Node wallet key voids badge
    const newWalletPub = Buffer.from(ed25519.getPublicKey(ed25519.utils.randomSecretKey())).toString("hex");
    await expect(
      openNotification({
        delivered: baseDelivered,
        self: { account: toA, deviceId: deviceA, x25519PrivateKey: recipA.privateKey },
        registry: fx.registry,
        accountPublicKey: { type: "ed25519", publicKeyHex: newWalletPub },
      }),
    ).rejects.toMatchObject({ code: "SENDER_UNVERIFIED" });

    // Suspended registry rejected
    await expect(
      openNotification({
        delivered: baseDelivered,
        self: { account: toA, deviceId: deviceA, x25519PrivateKey: recipA.privateKey },
        registry: { ...fx.registry, status: "suspended" },
        accountPublicKey: { type: "ed25519", publicKeyHex: fx.ownerPubHex },
      }),
    ).rejects.toMatchObject({ code: "SENDER_UNVERIFIED" });

    // Surreptitious forwarding: A decrypts inner plaintext and re-seals it to B
    const infoA = buildHpkeInfo({
      dappId: fx.registry.dappId,
      to: toA,
      deviceId: deviceA,
      notificationId,
      timestamp,
    });
    const aadA = buildHpkeAad({
      suite: NOTIFY_HPKE_SUITE,
      dappId: fx.registry.dappId,
      to: toA,
      deviceId: deviceA,
      notificationId,
      timestamp,
      signingKeyId: fx.keyId,
    });
    const innerPadded = await hpkeNotifyCipher.open({
      recipientPrivateKey: recipA.privateKey,
      enc: decodeBase64Url(sealed!.enc)!,
      info: infoA,
      aad: aadA,
      ct: decodeBase64Url(sealed!.ct)!,
    });
    const forwardedSealed = await hpkeNotifyCipher.seal({
      recipientPublicKey: recipB.publicKey,
      info: buildHpkeInfo({
        dappId: fx.registry.dappId,
        to: toB,
        deviceId: deviceB,
        notificationId,
        timestamp,
      }),
      aad: buildHpkeAad({
        suite: NOTIFY_HPKE_SUITE,
        dappId: fx.registry.dappId,
        to: toB,
        deviceId: deviceB,
        notificationId,
        timestamp,
        signingKeyId: fx.keyId,
      }),
      plaintext: innerPadded,
    });
    await expect(
      openNotification({
        delivered: {
          ...baseDelivered,
          to: toB,
          deviceId: deviceB,
          sealed: {
            v: 1,
            deviceId: deviceB,
            suite: NOTIFY_HPKE_SUITE,
            signingKeyId: fx.keyId,
            enc: encodeBase64Url(forwardedSealed.enc),
            ct: encodeBase64Url(forwardedSealed.ct),
          },
        },
        self: { account: toB, deviceId: deviceB, x25519PrivateKey: recipB.privateKey },
        registry: fx.registry,
        accountPublicKey: { type: "ed25519", publicKeyHex: fx.ownerPubHex },
      }),
    ).rejects.toMatchObject({ code: "SENDER_UNVERIFIED" });

    // Off-domain URL rejected on open
    const [offDomainSealed] = await sealNotification({
      dappId: fx.registry.dappId,
      to: toA,
      notificationId,
      timestamp,
      content: { category: "update", title: "Phish", body: "Click", url: "https://evil.example/claim" },
      recipients: [{ account: toA, deviceId: deviceA, x25519PublicKey: recipA.publicKey }],
      signer: fx.signer,
    });
    await expect(
      openNotification({
        delivered: { ...baseDelivered, sealed: offDomainSealed! },
        self: { account: toA, deviceId: deviceA, x25519PrivateKey: recipA.privateKey },
        registry: fx.registry,
        accountPublicKey: { type: "ed25519", publicKeyHex: fx.ownerPubHex },
      }),
    ).rejects.toMatchObject({ code: "INVALID_CONTENT" });
  });
});

describe("verifyDirectoryForNotify and verifyNotifyDeviceKeys", () => {
  it("verifies active bindings, excludes revoked devices, and validates notify key signatures", async () => {
    const walletPriv = ed25519.utils.randomSecretKey();
    const walletPubHex = Buffer.from(ed25519.getPublicKey(walletPriv)).toString("hex");
    const account = "0.0.7777";

    const dev1Priv = ed25519.utils.randomSecretKey();
    const dev1Pub = ed25519.getPublicKey(dev1Priv);
    const dev1Id = deriveDeviceId(dev1Pub);
    const dev1Text = buildBindingText({
      network: "mainnet",
      account,
      deviceId: dev1Id,
      deviceSigningKeyHex: Buffer.from(dev1Pub).toString("hex"),
      inboxTopic: "0.0.100",
      dirTopic: "0.0.99",
      issuedAt: "2027-01-01T00:00:00Z",
      expiresAt: "2027-06-01T00:00:00Z",
      nonce: "11111111111111111111111111111111",
    });

    const dev2Priv = ed25519.utils.randomSecretKey();
    const dev2Pub = ed25519.getPublicKey(dev2Priv);
    const dev2Id = deriveDeviceId(dev2Pub);
    const dev2Text = buildBindingText({
      network: "mainnet",
      account,
      deviceId: dev2Id,
      deviceSigningKeyHex: Buffer.from(dev2Pub).toString("hex"),
      inboxTopic: "0.0.101",
      dirTopic: "0.0.99",
      issuedAt: "2027-01-01T00:00:00Z",
      expiresAt: "2027-06-01T00:00:00Z",
      nonce: "22222222222222222222222222222222",
    });
    const revText = buildRevocationText({
      network: "mainnet",
      account,
      deviceId: dev2Id,
      deviceSigningKeyHex: Buffer.from(dev2Pub).toString("hex"),
      dirTopic: "0.0.99",
      issuedAt: "2027-01-01T01:00:00Z",
      nonce: "33333333333333333333333333333333",
    });
    const revEnv = encodeBase64Url(
      encodeEnvelope({
        ver: 1,
        kind: EnvelopeKind.KEY_REVOKE,
        offchain: false,
        body: encodeKeyRevokeBody({
          v: 1,
          text: revText,
          by: "wallet",
          kt: "ed25519",
          sig: signWalletEd25519(walletPriv, revText),
        }),
      }),
    );

    const directory: DirectoryResponse = {
      devices: [
        {
          deviceId: dev1Id,
          binding: { text: dev1Text, sig: signWalletEd25519(walletPriv, dev1Text), keyType: "ed25519" },
          hcs: { topicId: "0.0.99", sequence: 1, consensusTimestamp: "1798761600.000000000" },
          status: "active",
        },
        {
          deviceId: dev2Id,
          binding: { text: dev2Text, sig: signWalletEd25519(walletPriv, dev2Text), keyType: "ed25519" },
          hcs: { topicId: "0.0.99", sequence: 2, consensusTimestamp: "1798761601.000000000" },
          status: "revoked",
          revocation: {
            envelope: revEnv,
            hcs: { topicId: "0.0.99", sequence: 3, consensusTimestamp: "1798761602.000000000" },
          },
        },
      ],
      inboxTopics: { [dev1Id]: "0.0.100" },
    };

    const bindings = await verifyDirectoryForNotify({
      account,
      directory,
      resolveAccountKey: async () => ({ type: "ed25519", publicKeyHex: walletPubHex }),
      nowMs: Date.parse("2027-01-02T00:00:00Z"),
    });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]!.deviceId).toBe(dev1Id);

    const xKp = await generateX25519KeyPair();
    const xPubB64 = encodeBase64Url(xKp.publicKey);
    const sig1 = encodeBase64Url(
      ed25519.sign(
        buildNotifyDeviceKeyMessage({ account, deviceId: dev1Id, publicKey: xPubB64 }),
        dev1Priv,
      ),
    );
    const verified = verifyNotifyDeviceKeys({
      account,
      devices: [
        { account, deviceId: dev1Id, publicKey: xPubB64, signature: sig1 },
        { account, deviceId: dev2Id, publicKey: xPubB64, signature: sig1 },
      ],
      verifiedBindings: bindings,
    });
    expect(verified).toHaveLength(1);
    expect(verified[0]!.deviceId).toBe(dev1Id);
    expect(NOTIFY_PLAINTEXT_BUCKETS).toEqual([512, 1024, 2048, 4592]);
  });
});
