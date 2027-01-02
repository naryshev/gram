import { ed25519 } from "@noble/curves/ed25519.js";
import { isSmallOrderEd25519Key } from "./curve-fallback.js";
import type { MirrorClient } from "./mirror.js";
import type { DappRegistryEntry, DeliveredNotification } from "./notify-api.js";
import {
  NOTIFY_CT_BUCKETS,
  NOTIFY_HPKE_SUITE,
  decodeCanonicalBase64Url,
  detectSecretRequest,
  effectiveNotificationCategory,
  encodeCanonicalBase64Url,
  formatApprovedDappBadge,
  isSmallOrderX25519Key,
  isTimestampWithinSkew,
  isValidAccount,
  isValidDappId,
  isValidDappName,
  isValidDomain,
  isValidIsoUtcSeconds,
  stripUnsafeUnicode,
  unpadNotificationPlaintext,
  validateNotificationContent,
  validateNotificationUrl,
  type NotifyCategory,
  type NotifySenderClass,
  type SecretCheckResult,
  type UrlValidationResult,
} from "./notify-guards.js";
import type { LoadedNotifyKey } from "./notify-keys.js";
import { verifyWalletSignature, type AccountKey } from "./wallet-verify.js";

const REGISTRATION_DISCLAIMER =
  "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.";
const NONCE_HEX_RE = /^[0-9a-f]{32}$/;
const PRINTABLE_ASCII_LF_RE = /^[\x20-\x7E\n]+$/;

export interface VerifiedDapp {
  dappId: string;
  name: string;
  account: string;
  domains: string[];
  senderClass: NotifySenderClass;
  signingKeyId: string;
  signingPublicKey: Uint8Array;
  badge: string;
  approvedAt: string | null;
}

export interface VerifiedNotification {
  dappId: string;
  notificationId: string;
  box: "inbox" | "requests";
  to: string;
  deviceId: string;
  timestamp: string;
  acceptedAt: string;
  expiresAt: string;
  silent: boolean;
  acked: boolean;
  dapp: VerifiedDapp;
  rawCategory: NotifyCategory;
  category: NotifyCategory;
  title: string;
  body: string;
  url: string | null;
  urlCheck: UrlValidationResult;
  secretCheck: SecretCheckResult;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(out).set(bytes);
  return out;
}

export async function computeSigningKeyId(rawPublicKey: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(rawPublicKey)));
  return encodeCanonicalBase64Url(hash).slice(0, 22);
}

export function buildNotifyHpkeInfo(meta: {
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "gram/notify/hpke/v1",
      "hedera:mainnet",
      meta.dappId,
      meta.to,
      meta.deviceId,
      meta.notificationId,
      meta.timestamp,
    ]),
  );
}

export function buildNotifyHpkeAad(meta: {
  suite: string;
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
  signingKeyId: string;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "gram/notify/aad/v1",
      meta.suite,
      "hedera:mainnet",
      meta.dappId,
      meta.to,
      meta.deviceId,
      meta.notificationId,
      meta.timestamp,
      meta.signingKeyId,
    ]),
  );
}

export function buildNotifySigInput(meta: {
  suite: string;
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
  signingKeyId: string;
  contentJson: string;
}): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      "gram/notify/sig/v1",
      meta.suite,
      "hedera:mainnet",
      meta.dappId,
      meta.to,
      meta.deviceId,
      meta.notificationId,
      meta.timestamp,
      meta.signingKeyId,
      meta.contentJson,
    ]),
  );
}

export function verifyRegistrationText(dapp: DappRegistryEntry): boolean {
  const text = dapp.registration.text;
  if (!text || text.endsWith("\n") || !PRINTABLE_ASCII_LF_RE.test(text)) return false;
  const lines = text.split("\n");
  if (lines.length !== 12) return false;
  const sortedDomains = [...dapp.domains].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortedDomains.length < 1 || sortedDomains.length > 5) return false;
  const uniqueDomains = new Set(sortedDomains);
  if (uniqueDomains.size !== sortedDomains.length) return false;
  if (!sortedDomains.every((domain) => isValidDomain(domain))) return false;

  const serverLine = lines[2]!;
  if (!serverLine.startsWith("server: ")) return false;
  const serverDomain = serverLine.slice("server: ".length);
  if (!isValidDomain(serverDomain)) return false;

  const nonceLine = lines[9]!;
  if (!nonceLine.startsWith("nonce: ") || !NONCE_HEX_RE.test(nonceLine.slice("nonce: ".length))) {
    return false;
  }

  const expiresLine = lines[10]!;
  if (
    !expiresLine.startsWith("expires-at: ") ||
    !isValidIsoUtcSeconds(expiresLine.slice("expires-at: ".length))
  ) {
    return false;
  }

  return (
    lines[0] === "gram: register notification dapp" &&
    lines[1] === "v: 1" &&
    lines[3] === "network: mainnet" &&
    lines[4] === `dapp-id: ${dapp.dappId}` &&
    lines[5] === `account: ${dapp.account}` &&
    lines[6] === `name: ${dapp.name}` &&
    lines[7] === `domains: ${sortedDomains.join(",")}` &&
    lines[8] === `signing-key-ed25519: ${dapp.signingKey.publicKey}` &&
    lines[11] === REGISTRATION_DISCLAIMER
  );
}

export async function verifyDappRegistry(
  dapp: DappRegistryEntry | null,
  expectedDappId: string,
  mirror: Pick<MirrorClient, "getAccount">,
): Promise<VerifiedDapp | null> {
  if (!dapp) return null;
  if (!isValidDappId(expectedDappId) || dapp.dappId !== expectedDappId) return null;
  if (dapp.status !== "approved") return null;
  if (!isValidDappName(dapp.name) || !isValidAccount(dapp.account)) return null;
  if (!verifyRegistrationText(dapp)) return null;

  const signingPub = decodeCanonicalBase64Url(dapp.signingKey.publicKey, 32);
  if (!signingPub || isSmallOrderEd25519Key(signingPub)) return null;
  const expectedKeyId = await computeSigningKeyId(signingPub);
  if (dapp.signingKey.keyId !== expectedKeyId) return null;

  const popSig = decodeCanonicalBase64Url(dapp.signingKeySignature, 64);
  if (!popSig) return null;
  const popMsg = new TextEncoder().encode(`gram/notify/register-key/v1\n${dapp.registration.text}`);
  let popValid = false;
  try {
    popValid = ed25519.verify(popSig, popMsg, signingPub, { zip215: false });
  } catch {
    popValid = false;
  }
  if (!popValid) return null;

  const mirrorAccount = await mirror.getAccount(dapp.account).catch(() => null);
  if (!mirrorAccount || !mirrorAccount.keyHex || mirrorAccount.keyType === "UNSUPPORTED") {
    return null;
  }
  const expectedType: AccountKey["type"] =
    dapp.registration.walletKeyType === "ed25519" ? "ED25519" : "ECDSA_SECP256K1";
  if (mirrorAccount.keyType !== expectedType) return null;
  if (mirrorAccount.keyHex.toLowerCase() !== dapp.registration.walletPublicKeyHex.toLowerCase()) {
    return null;
  }

  const walletOk = await verifyWalletSignature({
    text: dapp.registration.text,
    signatureMapB64url: dapp.registration.walletSignature,
    key: { type: mirrorAccount.keyType, keyHex: mirrorAccount.keyHex },
  });
  if (!walletOk) return null;

  const badge = formatApprovedDappBadge(dapp);
  if (!badge) return null;

  const sortedDomains = [...dapp.domains].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    dappId: dapp.dappId,
    name: dapp.name,
    account: dapp.account,
    domains: sortedDomains,
    senderClass: dapp.senderClass,
    signingKeyId: dapp.signingKey.keyId,
    signingPublicKey: signingPub,
    badge,
    approvedAt: dapp.approvedAt,
  };
}

async function openHpkeEnvelope(
  key: LoadedNotifyKey,
  enc: Uint8Array,
  ct: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (key.mode === "native") {
    const { CipherSuite, DhkemX25519HkdfSha256, HkdfSha256, Aes128Gcm } = await import("@hpke/core");
    const suite = new CipherSuite({
      kem: new DhkemX25519HkdfSha256(),
      kdf: new HkdfSha256(),
      aead: new Aes128Gcm(),
    });
    const plain = await suite.open(
      {
        recipientKey: key.privateKey,
        enc: toArrayBuffer(enc),
        info: toArrayBuffer(info),
      },
      toArrayBuffer(ct),
      toArrayBuffer(aad),
    );
    return new Uint8Array(plain);
  }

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
  const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes128Gcm() });
  const recipientKey = await suite.kem.deserializePrivateKey(toArrayBuffer(key.privateKeyRaw));
  const plain = await suite.open(
    {
      recipientKey,
      enc: toArrayBuffer(enc),
      info: toArrayBuffer(info),
    },
    toArrayBuffer(ct),
    toArrayBuffer(aad),
  );
  return new Uint8Array(plain);
}

export async function openNotification(input: {
  delivered: DeliveredNotification;
  dapp: DappRegistryEntry | null;
  mirror: Pick<MirrorClient, "getAccount">;
  notifyKey: LoadedNotifyKey;
  sessionAccount: string;
  sessionDeviceId: string;
}): Promise<VerifiedNotification | null> {
  const { delivered, dapp, mirror, notifyKey, sessionAccount, sessionDeviceId } = input;
  if (delivered.sealed.v !== 1 || delivered.sealed.suite !== NOTIFY_HPKE_SUITE) return null;
  if (delivered.sealed.deviceId !== delivered.deviceId) return null;
  if (!isTimestampWithinSkew(delivered.timestamp, delivered.acceptedAt)) return null;

  const verifiedDapp = await verifyDappRegistry(dapp, delivered.dappId, mirror);
  if (!verifiedDapp) return null;

  const enc = decodeCanonicalBase64Url(delivered.sealed.enc, 32);
  if (!enc || isSmallOrderX25519Key(enc)) return null;
  const ct = decodeCanonicalBase64Url(delivered.sealed.ct);
  if (!ct || !(NOTIFY_CT_BUCKETS as readonly number[]).includes(ct.length)) return null;

  const info = buildNotifyHpkeInfo({
    dappId: delivered.dappId,
    to: delivered.to,
    deviceId: delivered.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
  });
  const aad = buildNotifyHpkeAad({
    suite: delivered.sealed.suite,
    dappId: delivered.dappId,
    to: delivered.to,
    deviceId: delivered.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
    signingKeyId: delivered.sealed.signingKeyId,
  });

  let paddedPlain: Uint8Array;
  try {
    paddedPlain = await openHpkeEnvelope(notifyKey, enc, ct, info, aad);
  } catch {
    return null;
  }

  const jsonBytes = unpadNotificationPlaintext(paddedPlain);
  if (!jsonBytes) return null;

  // Check session binding and keyId only after HPKE open + unpad succeeds.
  if (delivered.to !== sessionAccount || delivered.deviceId !== sessionDeviceId) return null;
  if (delivered.sealed.signingKeyId !== verifiedDapp.signingKeyId) return null;

  let rawJson: string;
  try {
    rawJson = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const outerKeys = Object.keys(parsed);
  if (outerKeys.length !== 2 || outerKeys[0] !== "content" || outerKeys[1] !== "sig") return null;

  const outer = parsed as { content: unknown; sig: unknown };
  if (typeof outer.sig !== "string") return null;
  const content = validateNotificationContent(outer.content);
  if (!content) return null;

  const canonicalOuter = JSON.stringify({ content, sig: outer.sig });
  if (canonicalOuter !== rawJson) return null;

  const sigBytes = decodeCanonicalBase64Url(outer.sig, 64);
  if (!sigBytes) return null;

  const contentJson = JSON.stringify({
    category: content.category,
    title: content.title,
    body: content.body,
    url: content.url,
  });
  const sigInput = buildNotifySigInput({
    suite: delivered.sealed.suite,
    dappId: delivered.dappId,
    to: delivered.to,
    deviceId: delivered.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
    signingKeyId: delivered.sealed.signingKeyId,
    contentJson,
  });

  let sigValid = false;
  try {
    sigValid = ed25519.verify(sigBytes, sigInput, verifiedDapp.signingPublicKey, { zip215: false });
  } catch {
    sigValid = false;
  }
  if (!sigValid) return null;

  const cleanTitle = stripUnsafeUnicode(content.title);
  const cleanBody = stripUnsafeUnicode(content.body);
  const secretCheck = detectSecretRequest(content);
  const urlCheck = validateNotificationUrl(content.url, verifiedDapp.domains);
  const category = effectiveNotificationCategory(content.category, verifiedDapp.senderClass);

  return {
    dappId: delivered.dappId,
    notificationId: delivered.notificationId,
    box: delivered.box,
    to: delivered.to,
    deviceId: delivered.deviceId,
    timestamp: delivered.timestamp,
    acceptedAt: delivered.acceptedAt,
    expiresAt: delivered.expiresAt,
    silent: delivered.silent,
    acked: delivered.acked,
    dapp: verifiedDapp,
    rawCategory: content.category,
    category,
    title: cleanTitle,
    body: cleanBody,
    url: content.url,
    urlCheck,
    secretCheck,
  };
}
