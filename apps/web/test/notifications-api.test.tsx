// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ed25519 } from "@noble/curves/ed25519.js";
import { memoryKeyStore } from "@gram/crypto";
import { PrivateKey } from "@hiero-ledger/sdk";
import {
  NOTIFY_HPKE_SUITE,
  SECRET_WARNING_BANNER,
  decodePunycodeDomain,
  detectSecretRequest,
  effectiveNotificationCategory,
  encodeCanonicalBase64Url,
  formatApprovedDappBadge,
  formatDomainDisplay,
  isSmallOrderX25519Key,
  isTimestampWithinSkew,
  padNotificationPlaintext,
  stripUnsafeUnicode,
  unpadNotificationPlaintext,
  validateNotificationUrl,
} from "../src/lib/notify-guards.js";
import {
  buildNotifyHpkeAad,
  buildNotifyHpkeInfo,
  buildNotifySigInput,
  computeSigningKeyId,
  openNotification,
  verifyDappRegistry,
  type VerifiedNotification,
} from "../src/lib/notify-crypto.js";
import {
  deleteNotifyDeviceKey,
  loadNotifyDeviceKey,
  loadOrCreateNotifyDeviceKey,
  signNotifyDeviceKey,
  verifyNotifyDeviceKeySignature,
  type LoadedNotifyKey,
} from "../src/lib/notify-keys.js";
import {
  clearNotifySeenForAccount,
  createNotifyService,
  unackedNotifyCount,
  useNotifyStore,
} from "../src/lib/notify-store.js";
import type {
  DappRegistryEntry,
  DeliveredNotification,
  NotifyApiClient,
  NotifySubscription,
} from "../src/lib/notify-api.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import type { StoredDevice } from "../src/lib/device-keys.js";
import { DappNotificationCard } from "../src/components/DappNotificationCard.js";
import { DappSubscriptionsSection } from "../src/components/DappSubscriptionsSection.js";
import { EmbedApp } from "../src/embed/EmbedApp.js";

const DAPP_ID = "dapp_" + "a1".repeat(16);
const NTF_ID = "ntf_" + "b2".repeat(16);
const NTF_ID_2 = "ntf_" + "c3".repeat(16);
const RECIPIENT = "0.0.9690555";
const OTHER_ACCOUNT = "0.0.10857167";
const DAPP_OWNER = "0.0.555555";
const DEVICE_ID = "0123456789abcdef";
const OTHER_DEVICE_ID = "fedcba9876543210";

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

function hederaPrefixed(text: string): Uint8Array {
  return new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
}

function makeFakeStoredDevice(account: string, deviceId: string): {
  device: StoredDevice;
  edPub: Uint8Array;
} {
  const seed = ed25519.utils.randomSecretKey();
  const edPub = ed25519.getPublicKey(seed);
  const device = {
    material: {
      network: "mainnet",
      account,
      deviceId,
      identity: new Uint8Array(),
      publicPackage: { leafNode: { signaturePublicKey: edPub } },
    },
    privatePackage: { signaturePrivateKey: seed },
    suite: {
      signature: {
        sign: async (sk: Uint8Array, msg: Uint8Array) => ed25519.sign(msg, sk),
      },
    },
  } as unknown as StoredDevice;
  return { device, edPub };
}

async function makeSignedDappFixture(overrides?: {
  dappId?: string;
  name?: string;
  domains?: string[];
  status?: DappRegistryEntry["status"];
  senderClass?: "standard" | "official";
  mirrorKeyHexOverride?: string;
  mirrorKeyTypeOverride?: "ED25519" | "ECDSA_SECP256K1";
}) {
  const dappId = overrides?.dappId ?? DAPP_ID;
  const name = overrides?.name ?? "SaucerSwap";
  const domains = [...(overrides?.domains ?? ["app.saucerswap.finance"])].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const walletPriv = PrivateKey.generateED25519();
  const walletPubHex = walletPriv.publicKey.toStringRaw();

  const signingSeed = ed25519.utils.randomSecretKey();
  const signingPub = ed25519.getPublicKey(signingSeed);
  const signingPubB64 = encodeCanonicalBase64Url(signingPub);
  const signingKeyId = await computeSigningKeyId(signingPub);

  const text = [
    "gram: register notification dapp",
    "v: 1",
    "server: app.usegram.app",
    "network: mainnet",
    `dapp-id: ${dappId}`,
    `account: ${DAPP_OWNER}`,
    `name: ${name}`,
    `domains: ${domains.join(",")}`,
    `signing-key-ed25519: ${signingPubB64}`,
    `nonce: ${"ab".repeat(16)}`,
    "expires-at: 2027-01-01T12:00:00Z",
    "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.",
  ].join("\n");

  const walletSigBytes = walletPriv.sign(hederaPrefixed(text));
  const walletSignature = encodeCanonicalBase64Url(walletSigBytes);
  const popMsg = new TextEncoder().encode(`gram/notify/register-key/v1\n${text}`);
  const signingKeySignature = encodeCanonicalBase64Url(ed25519.sign(popMsg, signingSeed));

  const dapp: DappRegistryEntry = {
    dappId,
    name,
    account: DAPP_OWNER,
    domains,
    status: overrides?.status ?? "approved",
    senderClass: overrides?.senderClass ?? "standard",
    signingKey: { keyId: signingKeyId, publicKey: signingPubB64, alg: "Ed25519" },
    registration: {
      text,
      walletSignature,
      walletKeyType: "ed25519",
      walletPublicKeyHex: walletPubHex,
    },
    signingKeySignature,
    revision: 1,
    approvedAt: "2027-01-01T12:05:00Z",
  };

  const mirror: Pick<MirrorClient, "getAccount"> = {
    async getAccount(accountId: string) {
      if (accountId !== DAPP_OWNER) return null;
      return {
        accountId: DAPP_OWNER,
        tinybars: 0n,
        hbar: "0",
        keyType: overrides?.mirrorKeyTypeOverride ?? "ED25519",
        keyHex: overrides?.mirrorKeyHexOverride ?? walletPubHex,
      };
    },
  };

  return { dapp, mirror, signingSeed, signingPub, signingKeyId };
}

async function sealTestNotification(input: {
  recipientPubBytes: Uint8Array;
  signingSeed: Uint8Array;
  signingKeyId: string;
  dappId?: string;
  to?: string;
  deviceId?: string;
  sealedDeviceId?: string;
  notificationId?: string;
  box?: "inbox" | "requests";
  timestamp?: string;
  acceptedAt?: string;
  silent?: boolean;
  acked?: boolean;
  category?: "security" | "service" | "update";
  title?: string;
  body?: string;
  url?: string | null;
  suite?: string;
  aadSuiteOverride?: string;
  sigSuiteOverride?: string;
  sigKeyIdOverride?: string;
  sigToOverride?: string;
  sigDeviceIdOverride?: string;
  corruptPaddingTail?: boolean;
  badPaddingLength?: boolean;
  rawOuterJsonOverride?: string;
  corruptInnerSig?: boolean;
}): Promise<DeliveredNotification> {
  const dappId = input.dappId ?? DAPP_ID;
  const to = input.to ?? RECIPIENT;
  const deviceId = input.deviceId ?? DEVICE_ID;
  const notificationId = input.notificationId ?? NTF_ID;
  const timestamp = input.timestamp ?? "2027-01-01T18:00:00Z";
  const acceptedAt = input.acceptedAt ?? "2027-01-01T18:00:10Z";
  const suite = input.suite ?? NOTIFY_HPKE_SUITE;

  const content = {
    category: input.category ?? "service",
    title: input.title ?? "Swap settled",
    body: input.body ?? "Your swap completed on Hedera mainnet.",
    url: input.url !== undefined ? input.url : "https://app.saucerswap.finance/swap",
  };
  const contentJson = JSON.stringify({
    category: content.category,
    title: content.title,
    body: content.body,
    url: content.url,
  });

  const sigInput = buildNotifySigInput({
    suite: input.sigSuiteOverride ?? suite,
    dappId,
    to: input.sigToOverride ?? to,
    deviceId: input.sigDeviceIdOverride ?? deviceId,
    notificationId,
    timestamp,
    signingKeyId: input.sigKeyIdOverride ?? input.signingKeyId,
    contentJson,
  });
  const sigBytes = ed25519.sign(sigInput, input.signingSeed);
  if (input.corruptInnerSig) sigBytes[0] = sigBytes[0]! ^ 0xff;
  const sig = encodeCanonicalBase64Url(sigBytes);
  const rawOuter = input.rawOuterJsonOverride ?? JSON.stringify({ content, sig });
  const padded = padNotificationPlaintext(new TextEncoder().encode(rawOuter));
  if (input.corruptPaddingTail) {
    padded[padded.length - 1] = 0x42;
  }
  if (input.badPaddingLength) {
    padded[0] = 0xff;
    padded[1] = 0xff;
  }

  const info = buildNotifyHpkeInfo({ dappId, to, deviceId, notificationId, timestamp });
  const aad = buildNotifyHpkeAad({
    suite: input.aadSuiteOverride ?? suite,
    dappId,
    to,
    deviceId,
    notificationId,
    timestamp,
    signingKeyId: input.signingKeyId,
  });

  const [{ CipherSuite, HkdfSha256, Aes128Gcm }, { Dhkem, XCurveDhkemPrimitives, x25519 }] =
    await Promise.all([import("@hpke/core"), import("@hpke/common")]);
  const kemKdf = new HkdfSha256();
  const kem = new Dhkem(0x0020, new XCurveDhkemPrimitives("X25519", 32, x25519, kemKdf), kemKdf);
  Object.defineProperties(kem, {
    secretSize: { value: 32 },
    encSize: { value: 32 },
    publicKeySize: { value: 32 },
    privateKeySize: { value: 32 },
  });
  const cs = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  const recipientKey = await cs.kem.deserializePublicKey(toArrayBuffer(input.recipientPubBytes));
  const sealed = await cs.seal(
    { recipientPublicKey: recipientKey, info: toArrayBuffer(info) },
    toArrayBuffer(padded),
    toArrayBuffer(aad),
  );

  return {
    type: "dapp_notification",
    box: input.box ?? "inbox",
    dappId,
    to,
    deviceId,
    notificationId,
    timestamp,
    acceptedAt,
    expiresAt: "2027-01-31T18:00:10Z",
    silent: input.silent ?? false,
    acked: input.acked ?? false,
    sealed: {
      v: 1,
      deviceId: input.sealedDeviceId ?? deviceId,
      suite,
      signingKeyId: input.signingKeyId,
      enc: encodeCanonicalBase64Url(new Uint8Array(sealed.enc)),
      ct: encodeCanonicalBase64Url(new Uint8Array(sealed.ct)),
    },
  };
}

describe("Gram Notifications API v1 — guards (C3, C4, C5, C6, C7, C9, padding)", () => {
  it("C3: decodes punycode domains and shows both Unicode and xn-- forms", () => {
    const decoded = decodePunycodeDomain("xn--pple-43d.com");
    expect(decoded.isPunycode).toBe(true);
    expect(decoded.ascii).toBe("xn--pple-43d.com");
    expect(decoded.unicode).not.toBe(decoded.ascii);
    const display = formatDomainDisplay("xn--pple-43d.com");
    expect(display).toContain("xn--pple-43d.com");
    expect(display).toContain(decoded.unicode);

    const badge = formatApprovedDappBadge({
      name: "Lookalike",
      status: "approved",
      domains: ["xn--pple-43d.com"],
    });
    expect(badge).toBe(`Verified · Lookalike (${display})`);
    expect(
      formatApprovedDappBadge({ name: "Suspended", status: "suspended", domains: ["example.com"] }),
    ).toBeNull();
  });

  it("C4: enforces exact https host match and rejects http, userinfo, port, lookalikes, punycode mismatch", () => {
    const domains = ["app.saucerswap.finance"];
    expect(validateNotificationUrl("https://app.saucerswap.finance/swap?id=1", domains).allowed).toBe(
      true,
    );
    expect(validateNotificationUrl("http://app.saucerswap.finance/swap", domains).allowed).toBe(false);
    expect(validateNotificationUrl("javascript:alert(1)", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://sub.app.saucerswap.finance/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://app.saucerswap.finance.evil.com/", domains).allowed).toBe(
      false,
    );
    expect(validateNotificationUrl("https://xn--app-saucerswap.finance/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://user@app.saucerswap.finance/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://@app.saucerswap.finance/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://app.saucerswap.finance:443/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://app.saucerswap.finance:8443/", domains).allowed).toBe(false);
    expect(validateNotificationUrl("https://evil.com\\@app.saucerswap.finance/", domains).allowed).toBe(
      false,
    );
    expect(validateNotificationUrl("https://app.saucerswap.finance./", domains).allowed).toBe(false);
  });

  it("C5: blocks seed phrase, recovery phrase, mnemonic, private key and obfuscated variants", () => {
    const bad = [
      { title: "Action", body: "Please enter your seed phrase to continue", url: null },
      { title: "Verify", body: "Submit your recovery phrase now", url: null },
      { title: "Urgent", body: "Paste your private key", url: null },
      { title: "Backup", body: "Confirm your 24-word mnemonic", url: null },
      { title: "Obfuscated", body: "Enter s e e d  p h r a s e", url: null },
      { title: "ZW", body: "Share pr\u200bivate key", url: null },
      { title: "URL", body: "Check link", url: "https://app.example.com/enter-seed-phrase" },
    ];
    for (const item of bad) {
      expect(detectSecretRequest(item).blocked).toBe(true);
    }
    expect(
      detectSecretRequest({
        title: "Pool reward ready",
        body: "Your liquidity reward is ready to claim.",
        url: "https://app.saucerswap.finance/rewards",
      }).blocked,
    ).toBe(false);
  });

  it("C6: strips bidi overrides, isolates, zero-width and Unicode tag characters", () => {
    const input = "Hello \u202Eevil\u202C \u2066iso\u2069 \u200Bzw\uFEFF \uDB40\uDC41tag";
    const cleaned = stripUnsafeUnicode(input);
    expect(cleaned).not.toContain("\u202E");
    expect(cleaned).not.toContain("\u2066");
    expect(cleaned).not.toContain("\u200B");
    expect(cleaned).not.toContain("\uDB40\uDC41");
    expect(cleaned).toContain("Hello");
  });

  it("C7: restricts security category styling to official senderClass only", () => {
    expect(effectiveNotificationCategory("security", "official")).toBe("security");
    expect(effectiveNotificationCategory("security", "standard")).toBe("service");
    expect(effectiveNotificationCategory("security", undefined)).toBe("service");
    expect(effectiveNotificationCategory("update", "standard")).toBe("update");
  });

  it("padding: enforces exact bucket sizes, u16be bounds, and all-zero tail", () => {
    const payload = new TextEncoder().encode('{"ok":true}');
    const padded = padNotificationPlaintext(payload);
    expect(padded.length).toBe(512);
    expect(Array.from(unpadNotificationPlaintext(padded) ?? [])).toEqual(Array.from(payload));

    // Non-bucket size rejected
    expect(unpadNotificationPlaintext(new Uint8Array(513))).toBeNull();
    // Zero length rejected
    expect(unpadNotificationPlaintext(new Uint8Array(512))).toBeNull();
    // Length > bucket - 2 rejected
    const badLen = new Uint8Array(512);
    badLen[0] = 0x02;
    badLen[1] = 0x00; // 512 > 510
    expect(unpadNotificationPlaintext(badLen)).toBeNull();
    // Nonzero tail byte rejected
    const dirtyTail = new Uint8Array(padded);
    dirtyTail[padded.length - 1] = 1;
    expect(unpadNotificationPlaintext(dirtyTail)).toBeNull();
  });

  it("C9 & X25519: checks timestamp skew window and rejects low-order X25519 keys", () => {
    expect(isTimestampWithinSkew("2027-01-01T18:00:00Z", "2027-01-01T18:05:00Z")).toBe(true);
    expect(isTimestampWithinSkew("2027-01-01T18:00:00Z", "2027-01-01T18:06:00Z")).toBe(false);
    expect(isSmallOrderX25519Key(new Uint8Array(32))).toBe(true);
    const one = new Uint8Array(32);
    one[0] = 1;
    expect(isSmallOrderX25519Key(one)).toBe(true);
  });
});

describe("Gram Notifications API v1 — device key & crypto verification (C1, C10)", () => {
  it("C10: stores wrapped/non-extractable X25519 key, signs NotifyDeviceKey, verifies & deletes on replace/wipe", async () => {
    const store = memoryKeyStore();
    const { device, edPub } = makeFakeStoredDevice(RECIPIENT, DEVICE_ID);

    const key = await loadOrCreateNotifyDeviceKey(store, DEVICE_ID, { forceWrapped: true });
    expect(key.mode).toBe("wrapped");
    expect(key.publicKeyBytes.length).toBe(32);

    // Raw private key bytes are wrapped, never stored in plaintext.
    const storedWrapped = await store.get("notify-x25519-wrapped");
    expect(storedWrapped).toBeDefined();
    if (key.mode === "wrapped" && storedWrapped) {
      expect(Buffer.from(storedWrapped).includes(Buffer.from(key.privateKeyRaw))).toBe(false);
    }

    const signed = await signNotifyDeviceKey(device, key.publicKeyB64);
    expect(
      verifyNotifyDeviceKeySignature(
        {
          account: RECIPIENT,
          deviceId: DEVICE_ID,
          publicKey: signed.publicKey,
          signature: signed.signature,
        },
        edPub,
      ),
    ).toBe(true);

    // Tampered account / deviceId / publicKey fails verification.
    expect(
      verifyNotifyDeviceKeySignature(
        {
          account: OTHER_ACCOUNT,
          deviceId: DEVICE_ID,
          publicKey: signed.publicKey,
          signature: signed.signature,
        },
        edPub,
      ),
    ).toBe(false);

    // Replacement deletes old key; explicit delete removes everything.
    const replaced = await loadOrCreateNotifyDeviceKey(store, DEVICE_ID, {
      forceReplace: true,
      forceWrapped: true,
    });
    expect(replaced.publicKeyB64).not.toBe(key.publicKeyB64);
    await deleteNotifyDeviceKey(store);
    expect(await loadNotifyDeviceKey(store, DEVICE_ID)).toBeNull();
  });

  it("C1: opens valid sealed notification and rejects every single verification failure", async () => {
    const store = memoryKeyStore();
    const notifyKey: LoadedNotifyKey = await loadOrCreateNotifyDeviceKey(store, DEVICE_ID, {
      forceWrapped: true,
    });
    const fixture = await makeSignedDappFixture({ senderClass: "official" });

    const validDelivered = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      category: "security",
    });

    const opened = await openNotification({
      delivered: validDelivered,
      dapp: fixture.dapp,
      mirror: fixture.mirror,
      notifyKey,
      sessionAccount: RECIPIENT,
      sessionDeviceId: DEVICE_ID,
    });
    expect(opened).not.toBeNull();
    expect(opened?.dapp.badge).toBe("Verified · SaucerSwap (app.saucerswap.finance)");
    expect(opened?.category).toBe("security");

    // 1. Registry 404 (suspended / missing)
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: null,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 2. Non-approved status
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: { ...fixture.dapp, status: "suspended" },
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 3. Registration text field mismatch (tampered displayed name)
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: { ...fixture.dapp, name: "SpoofedName" },
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 4. Invalid signingKeySignature PoP
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: { ...fixture.dapp, signingKeySignature: encodeCanonicalBase64Url(new Uint8Array(64)) },
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 5b. Registration walletPublicKeyHex differs from Mirror key even when sig matches Mirror key
    expect(
      await verifyDappRegistry(
        {
          ...fixture.dapp,
          registration: { ...fixture.dapp.registration, walletPublicKeyHex: "ee".repeat(32) },
        },
        DAPP_ID,
        fixture.mirror,
      ),
    ).toBeNull();

    // 5. Rotated Mirror Node key
    const rotatedFixture = await makeSignedDappFixture({
      mirrorKeyHexOverride: "ff".repeat(32),
    });
    expect(await verifyDappRegistry(rotatedFixture.dapp, DAPP_ID, rotatedFixture.mirror)).toBeNull();

    // 6. Wrong suite in AAD
    const wrongAadSuite = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      aadSuiteOverride: "HPKE-v1-0020-0001-0002",
    });
    expect(
      await openNotification({
        delivered: wrongAadSuite,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 7. Nonzero padding tail inside ciphertext
    const dirtyPadding = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      corruptPaddingTail: true,
    });
    expect(
      await openNotification({
        delivered: dirtyPadding,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 8. Length prefix > bucket - 2 inside ciphertext
    const badLen = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      badPaddingLength: true,
    });
    expect(
      await openNotification({
        delivered: badLen,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 9. Session account mismatch (surreptitious forwarding)
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: OTHER_ACCOUNT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 10. Session deviceId mismatch
    expect(
      await openNotification({
        delivered: validDelivered,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: OTHER_DEVICE_ID,
      }),
    ).toBeNull();

    // 11. Inner signature tampered suite / signingKeyId / to / sig bytes
    for (const override of [
      { sigSuiteOverride: "HPKE-v1-0020-0001-0002" },
      { sigKeyIdOverride: "wrong-key-id-000000000" },
      { sigToOverride: OTHER_ACCOUNT },
      { sigDeviceIdOverride: OTHER_DEVICE_ID },
      { corruptInnerSig: true },
    ]) {
      const badSig = await sealTestNotification({
        recipientPubBytes: notifyKey.publicKeyBytes,
        signingSeed: fixture.signingSeed,
        signingKeyId: fixture.signingKeyId,
        ...override,
      });
      expect(
        await openNotification({
          delivered: badSig,
          dapp: fixture.dapp,
          mirror: fixture.mirror,
          notifyKey,
          sessionAccount: RECIPIENT,
          sessionDeviceId: DEVICE_ID,
        }),
      ).toBeNull();
    }

    // 12. Non-canonical outer JSON (extra whitespace / unknown field)
    const nonCanonical = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      rawOuterJsonOverride: '{"content": {"category":"service","title":"Hi","body":"b","url":null}, "sig": "aa"}',
    });
    expect(
      await openNotification({
        delivered: nonCanonical,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();

    // 13. Stale timestamp (> 330s from acceptedAt)
    const stale = await sealTestNotification({
      recipientPubBytes: notifyKey.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      timestamp: "2027-01-01T17:00:00Z",
      acceptedAt: "2027-01-01T18:00:00Z",
    });
    expect(
      await openNotification({
        delivered: stale,
        dapp: fixture.dapp,
        mirror: fixture.mirror,
        notifyKey,
        sessionAccount: RECIPIENT,
        sessionDeviceId: DEVICE_ID,
      }),
    ).toBeNull();
  });
});

describe("Gram Notifications API v1 — store, dedup, flag & mute (C2, C9, C12, C13)", () => {
  beforeEach(() => {
    clearNotifySeenForAccount(RECIPIENT);
    useNotifyStore.getState().reset(null);
    useNotifyStore.getState().setEnabled(false);
  });

  afterEach(() => {
    cleanup();
  });

  it("C2, C9, C12, C13: hides UI when flag off, refetches registry, deduplicates across reloads, mutes security badge count", async () => {
    const store = memoryKeyStore();
    const { device } = makeFakeStoredDevice(RECIPIENT, DEVICE_ID);
    const key = await loadOrCreateNotifyDeviceKey(store, DEVICE_ID, { forceWrapped: true });
    const fixture = await makeSignedDappFixture({ senderClass: "official" });

    const n1 = await sealTestNotification({
      recipientPubBytes: key.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      notificationId: NTF_ID,
      category: "security",
      silent: true,
    });
    const n2 = await sealTestNotification({
      recipientPubBytes: key.publicKeyBytes,
      signingSeed: fixture.signingSeed,
      signingKeyId: fixture.signingKeyId,
      notificationId: NTF_ID_2,
      category: "service",
      silent: false,
    });

    let flagOn = false;
    let dappSuspended = false;
    let getDappCalls = 0;

    const apiMock: NotifyApiClient = {
      getCapabilities: vi.fn(async () => ({ notifyApi: flagOn })),
      getDapp: vi.fn(async () => {
        getDappCalls += 1;
        return dappSuspended ? null : fixture.dapp;
      }),
      getDeviceKey: vi.fn(async () => null),
      putDeviceKey: vi.fn(async (body) => ({
        account: RECIPIENT,
        deviceId: DEVICE_ID,
        ...body,
      })),
      listSubscriptions: vi.fn(async () => ({ subscriptions: [], nextCursor: null })),
      getSubscription: vi.fn(async () => ({
        dappId: DAPP_ID,
        state: "allowed" as const,
        updatedAt: null,
        dapp: fixture.dapp,
      })),
      allowDapp: vi.fn(async () => ({
        dappId: DAPP_ID,
        state: "allowed" as const,
        updatedAt: null,
        dapp: fixture.dapp,
      })),
      muteDapp: vi.fn(async () => ({
        dappId: DAPP_ID,
        state: "muted" as const,
        updatedAt: null,
        dapp: fixture.dapp,
      })),
      unsubscribeDapp: vi.fn(async () => ({
        dappId: DAPP_ID,
        state: "unsubscribed" as const,
        updatedAt: null,
        dapp: fixture.dapp,
      })),
      listInbox: vi.fn(async ({ box }) => ({
        // Deliver n1 twice to test dedup
        notifications: box === "inbox" ? [n1, n1, n2] : [],
        nextCursor: null,
      })),
      getNotification: vi.fn(async () => null),
      ackNotifications: vi.fn(async () => ({ acked: 1 })),
      deleteNotification: vi.fn(async () => undefined),
    };

    const service = createNotifyService({
      baseUrl: "https://api.example.test",
      mirror: fixture.mirror,
      apiClient: apiMock,
    });
    const ctx = {
      accountId: RECIPIENT,
      device,
      store,
      getAccessToken: () => "tok",
    };

    // Flag off: nothing loaded (C12)
    await service.syncForAccount(ctx);
    expect(useNotifyStore.getState().enabled).toBe(false);
    expect(useNotifyStore.getState().inbox).toHaveLength(0);

    // Flag on: loads, deduplicates n1, mutes n1's badge count even though security (C9, C13)
    flagOn = true;
    await service.syncForAccount(ctx);
    expect(useNotifyStore.getState().enabled).toBe(true);
    expect(useNotifyStore.getState().inbox).toHaveLength(2);
    expect(unackedNotifyCount(useNotifyStore.getState().inbox)).toBe(1); // n1 is muted security -> 0, n2 -> 1

    // Delete n2 -> persisted tombstone drops n2 even if server re-delivers after reload (C9)
    await service.deleteNotification(ctx, DAPP_ID, NTF_ID_2);
    const serviceReloaded = createNotifyService({
      baseUrl: "https://api.example.test",
      mirror: fixture.mirror,
      apiClient: apiMock,
    });
    await serviceReloaded.syncForAccount(ctx);
    expect(useNotifyStore.getState().inbox.map((i) => i.notificationId)).toEqual([NTF_ID]);

    // Suspend dApp -> registry refetched (C2), notification hidden
    const callsBefore = getDappCalls;
    dappSuspended = true;
    await serviceReloaded.refreshInbox(ctx);
    expect(getDappCalls).toBeGreaterThan(callsBefore);
    expect(useNotifyStore.getState().inbox).toHaveLength(0);
  });
});

describe("Gram Notifications API v1 — UI components (C2, C3, C4, C5, C6, C7, C8, C11, C12)", () => {
  afterEach(() => {
    cleanup();
  });

  function makeVerifiedNotification(overrides?: Partial<VerifiedNotification>): VerifiedNotification {
    return {
      dappId: DAPP_ID,
      notificationId: NTF_ID,
      box: "inbox",
      to: RECIPIENT,
      deviceId: DEVICE_ID,
      timestamp: "2027-01-01T18:00:00Z",
      acceptedAt: "2027-01-01T18:00:10Z",
      expiresAt: "2027-01-31T18:00:10Z",
      silent: false,
      acked: false,
      dapp: {
        dappId: DAPP_ID,
        name: "SaucerSwap",
        account: DAPP_OWNER,
        domains: ["app.saucerswap.finance"],
        senderClass: "standard",
        signingKeyId: "key123",
        signingPublicKey: new Uint8Array(32),
        badge: "Verified · SaucerSwap (app.saucerswap.finance)",
        approvedAt: "2027-01-01T12:05:00Z",
      },
      rawCategory: "service",
      category: "service",
      title: "Swap settled",
      body: "Visit https://evil.example/phish or <img src=x onerror=alert(1)>",
      url: "https://app.saucerswap.finance/swap",
      urlCheck: {
        allowed: true,
        href: "https://app.saucerswap.finance/swap",
        host: "app.saucerswap.finance",
      },
      secretCheck: { blocked: false },
      ...overrides,
    };
  }

  it("C2, C4, C5, C11: renders badge + tap details, permanent banner, inert body URLs/images, and link confirm sheet", async () => {
    const item = makeVerifiedNotification();
    const verifyFresh = vi.fn(async () => item.dapp);
    render(<DappNotificationCard notification={item} verifyDappFresh={verifyFresh} />);

    // C5: permanent banner & zero inputs
    expect(screen.getByTestId("dapp-safety-banner").textContent).toBe(SECRET_WARNING_BANNER);
    expect(document.querySelectorAll("input, textarea")).toHaveLength(0);

    // C2 / Q3: badge text and tap details
    const badgeBtn = screen.getByTestId("dapp-approved-badge");
    expect(badgeBtn.textContent).toContain("Verified · SaucerSwap (app.saucerswap.finance)");
    fireEvent.click(badgeBtn);
    expect(screen.getByTestId("dapp-badge-details").textContent).toContain("Approved by Gram");

    // C11 & C4: no <img> tags and no autolinked <a> inside body
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(document.querySelectorAll("a")).toHaveLength(0);

    // C4: clicking structured link re-checks registry fresh & opens confirm sheet with noopener noreferrer
    fireEvent.click(screen.getByTestId("dapp-link-trigger"));
    await waitFor(() => expect(screen.getByTestId("dapp-link-confirm-sheet")).toBeTruthy());
    expect(verifyFresh).toHaveBeenCalledWith(DAPP_ID);
    const openAnchor = screen.getByTestId("dapp-confirm-open") as HTMLAnchorElement;
    expect(openAnchor.getAttribute("href")).toBe("https://app.saucerswap.finance/swap");
    expect(openAnchor.getAttribute("rel")).toBe("noopener noreferrer");
    expect(openAnchor.getAttribute("target")).toBe("_blank");
  });

  it("Q1/Q5 & C8: keeps links inert in Requests box and explains Decline is permanent", () => {
    const onDecline = vi.fn(async () => undefined);
    const item = makeVerifiedNotification({ box: "requests" });
    render(<DappNotificationCard notification={item} onAllow={async () => {}} onDecline={onDecline} />);

    expect(screen.queryByTestId("dapp-link-trigger")).toBeNull();
    expect(screen.getByTestId("dapp-unverified-url").textContent).toContain(
      "Allow this dApp to enable links",
    );
    expect(screen.getByText(/Declining is permanent/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Decline permanently/i }));
    expect(onDecline).toHaveBeenCalledTimes(1);
  });

  it("C5: hides title, body, and link when secret-request blocker triggers", () => {
    const item = makeVerifiedNotification({
      title: "Enter your seed phrase",
      body: "Paste your 24-word recovery phrase here",
      secretCheck: { blocked: true, reason: "seed phrase" },
    });
    render(<DappNotificationCard notification={item} />);
    expect(screen.getByTestId("dapp-secret-blocked")).toBeTruthy();
    expect(screen.queryByText(/Paste your 24-word/i)).toBeNull();
    expect(screen.queryByTestId("dapp-link-trigger")).toBeNull();
  });

  it("C7: applies security styling only when category is security (official senderClass)", () => {
    const { rerender } = render(
      <DappNotificationCard notification={makeVerifiedNotification({ category: "security" })} />,
    );
    expect(screen.getByTestId("dapp-notification-card").className).toContain("is-security");
    expect(screen.getByTestId("dapp-category-pill").textContent).toBe("Security alert");

    rerender(
      <DappNotificationCard notification={makeVerifiedNotification({ category: "service" })} />,
    );
    expect(screen.getByTestId("dapp-notification-card").className).not.toContain("is-security");
    expect(screen.getByTestId("dapp-category-pill").textContent).toBe("Service");
  });

  it("C8 & Q4: Settings dApp subscriptions renders Allow/Mute/Unsubscribe and Pending re-approval", () => {
    const onUnsub = vi.fn(async () => undefined);
    const subs: NotifySubscription[] = [
      {
        dappId: DAPP_ID,
        state: "allowed",
        updatedAt: "2027-01-01T18:00:00Z",
        dapp: {
          dappId: DAPP_ID,
          name: "SaucerSwap",
          account: DAPP_OWNER,
          domains: ["app.saucerswap.finance"],
          status: "pending",
          senderClass: "standard",
          signingKey: { keyId: "k", publicKey: "p", alg: "Ed25519" },
          registration: { text: "", walletSignature: "", walletKeyType: "ed25519", walletPublicKeyHex: "" },
          signingKeySignature: "",
          revision: 2,
          approvedAt: null,
        },
      },
    ];
    render(
      <DappSubscriptionsSection
        subscriptions={subs}
        onAllow={async () => {}}
        onMute={async () => {}}
        onUnsubscribe={onUnsub}
      />,
    );
    expect(screen.getByText("Pending re-approval")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
    expect(onUnsub).toHaveBeenCalledWith(DAPP_ID);
  });

  it("C12: /embed never renders notification or consent UI", () => {
    render(
      <MemoryRouter>
        <EmbedApp />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("dapp-notification-card")).toBeNull();
    expect(screen.queryByTestId("dapp-subscriptions-section")).toBeNull();
  });

  it("C3 & C4: blocks link if dApp suspended at click time and shows punycode in confirm sheet", async () => {
    const punyDomain = "xn--pple-43d.com";
    const item = makeVerifiedNotification({
      dapp: {
        dappId: DAPP_ID,
        name: "PunyApp",
        account: DAPP_OWNER,
        domains: [punyDomain],
        senderClass: "standard",
        signingKeyId: "key123",
        signingPublicKey: new Uint8Array(32),
        badge: `Verified · PunyApp (${formatDomainDisplay(punyDomain)})`,
        approvedAt: "2027-01-01T12:05:00Z",
      },
      url: `https://${punyDomain}/claim`,
      urlCheck: {
        allowed: true,
        href: `https://${punyDomain}/claim`,
        host: punyDomain,
      },
    });

    // Click-time recheck passes -> confirm sheet reveals xn-- punycode
    const { rerender } = render(
      <DappNotificationCard notification={item} verifyDappFresh={async () => item.dapp} />,
    );
    fireEvent.click(screen.getByTestId("dapp-link-trigger"));
    await waitFor(() => expect(screen.getByTestId("dapp-link-confirm-sheet")).toBeTruthy());
    expect(screen.getByTestId("dapp-link-confirm-sheet").textContent).toContain(punyDomain);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Click-time recheck returns null (suspended) -> blocked, no confirm sheet
    rerender(<DappNotificationCard notification={item} verifyDappFresh={async () => null} />);
    fireEvent.click(screen.getByTestId("dapp-link-trigger"));
    await waitFor(() => expect(screen.getByText(/no longer approved/i)).toBeTruthy());
    expect(screen.queryByTestId("dapp-link-confirm-sheet")).toBeNull();
  });
});
