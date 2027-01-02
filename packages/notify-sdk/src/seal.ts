import {
  NOTIFY_HPKE_SUITE,
  NOTIFY_MAX_CONTENT_JSON_BYTES,
  NotifyContentSchema,
  type Dapp,
  type DeliveredNotification,
  type NotifyContent,
  type SealedEnvelope,
} from "@gram/api-client";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { hpkeNotifyCipher, type NotifyCipher } from "./cipher.js";
import {
  buildDappRegistrationKeyProofMessage,
  deriveSigningKeyId,
  isUsableEd25519Key,
  verifyEd25519Strict,
} from "./curves.js";
import type { VerifiedNotifyRecipient } from "./directory.js";
import { NotifyError } from "./errors.js";
import { padPlaintext, unpadPlaintext } from "./padding.js";
import { verifyHederaSignedMessage, type AccountPublicKey } from "./wallet-verify.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface NotifySigner {
  keyId: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasDisallowedControls(str: string, allowLf: boolean): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (allowLf && c === 0x0a) continue;
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

export function validateNotificationUrl(url: string, allowedDomains: readonly string[]): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new NotifyError("INVALID_CONTENT", "notification url is not a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new NotifyError("INVALID_CONTENT", "notification url must use https");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    throw new NotifyError("INVALID_CONTENT", "notification url must not contain userinfo or port");
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedDomains.includes(host)) {
    throw new NotifyError("INVALID_CONTENT", "notification url host is not in dApp domains");
  }
}

export function canonicalContentJson(content: NotifyContent): string {
  const parsed = NotifyContentSchema.safeParse(content);
  if (!parsed.success) {
    throw new NotifyError("INVALID_CONTENT", "notification content failed schema validation");
  }
  const { category, title, body, url } = parsed.data;
  if (
    hasLoneSurrogate(title) ||
    hasLoneSurrogate(body) ||
    (url !== null && hasLoneSurrogate(url))
  ) {
    throw new NotifyError("INVALID_CONTENT", "notification content contains lone surrogates");
  }
  if (hasDisallowedControls(title, false) || hasDisallowedControls(body, true)) {
    throw new NotifyError("INVALID_CONTENT", "notification content contains disallowed control chars");
  }
  const json = JSON.stringify({ category, title, body, url });
  if (encoder.encode(json).byteLength > NOTIFY_MAX_CONTENT_JSON_BYTES) {
    throw new NotifyError("INVALID_CONTENT", "notification contentJson exceeds 4096 UTF-8 bytes");
  }
  return json;
}

export function buildHpkeInfo(input: {
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      "gram/notify/hpke/v1",
      "hedera:mainnet",
      input.dappId,
      input.to,
      input.deviceId,
      input.notificationId,
      input.timestamp,
    ]),
  );
}

export function buildHpkeAad(input: {
  suite: typeof NOTIFY_HPKE_SUITE;
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
  signingKeyId: string;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      "gram/notify/aad/v1",
      input.suite,
      "hedera:mainnet",
      input.dappId,
      input.to,
      input.deviceId,
      input.notificationId,
      input.timestamp,
      input.signingKeyId,
    ]),
  );
}

export function buildSigInput(input: {
  suite: typeof NOTIFY_HPKE_SUITE;
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
  signingKeyId: string;
  contentJson: string;
}): Uint8Array {
  return encoder.encode(
    JSON.stringify([
      "gram/notify/sig/v1",
      input.suite,
      "hedera:mainnet",
      input.dappId,
      input.to,
      input.deviceId,
      input.notificationId,
      input.timestamp,
      input.signingKeyId,
      input.contentJson,
    ]),
  );
}

function parseDappRegistrationText(text: string): {
  dappId: string;
  account: string;
  name: string;
  domains: string[];
  signingPublicKey: string;
} | null {
  if (text.endsWith("\n")) return null;
  const lines = text.split("\n");
  if (
    lines.length !== 12 ||
    lines[0] !== "gram: register notification dapp" ||
    lines[1] !== "v: 1" ||
    lines[3] !== "network: mainnet" ||
    lines[11] !==
      "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction."
  ) {
    return null;
  }
  const f = (idx: number, key: string): string | null => {
    const line = lines[idx];
    const p = `${key}: `;
    return line && line.startsWith(p) ? line.slice(p.length) : null;
  };
  const dappId = f(4, "dapp-id");
  const account = f(5, "account");
  const name = f(6, "name");
  const domainsStr = f(7, "domains");
  const signingPublicKey = f(8, "signing-key-ed25519");
  if (!dappId || !account || !name || !domainsStr || !signingPublicKey) return null;
  return {
    dappId,
    account,
    name,
    domains: domainsStr.split(","),
    signingPublicKey,
  };
}

export function verifyApprovedRegistry(
  registry: Dapp,
  accountPublicKey: AccountPublicKey,
): Uint8Array {
  if (registry.status !== "approved") {
    throw new NotifyError("SENDER_UNVERIFIED", "dApp is not approved");
  }
  const parsed = parseDappRegistrationText(registry.registration.text);
  if (!parsed) {
    throw new NotifyError("SENDER_UNVERIFIED", "registration text is malformed");
  }
  const sortedDomains = [...registry.domains].sort();
  if (
    parsed.dappId !== registry.dappId ||
    parsed.account !== registry.account ||
    parsed.name !== registry.name ||
    parsed.domains.join(",") !== sortedDomains.join(",") ||
    parsed.signingPublicKey !== registry.signingKey.publicKey
  ) {
    throw new NotifyError("SENDER_UNVERIFIED", "registry fields do not match registration text");
  }
  const signingPub = decodeBase64Url(registry.signingKey.publicKey);
  if (!signingPub || !isUsableEd25519Key(signingPub)) {
    throw new NotifyError("SENDER_UNVERIFIED", "registry signing key is invalid");
  }
  if (deriveSigningKeyId(signingPub) !== registry.signingKey.keyId) {
    throw new NotifyError("SENDER_UNVERIFIED", "registry signingKey.keyId mismatch");
  }
  const popSig = decodeBase64Url(registry.signingKeySignature);
  if (
    !popSig ||
    !verifyEd25519Strict(
      signingPub,
      buildDappRegistrationKeyProofMessage(registry.registration.text),
      popSig,
    )
  ) {
    throw new NotifyError("SENDER_UNVERIFIED", "signingKey proof-of-possession failed");
  }
  if (
    registry.registration.walletKeyType !== accountPublicKey.type ||
    registry.registration.walletPublicKeyHex !== accountPublicKey.publicKeyHex
  ) {
    throw new NotifyError("SENDER_UNVERIFIED", "dApp account wallet key rotated or mismatched");
  }
  if (
    !verifyHederaSignedMessage({
      text: registry.registration.text,
      signatureMapB64url: registry.registration.walletSignature,
      key: accountPublicKey,
    })
  ) {
    throw new NotifyError("SENDER_UNVERIFIED", "wallet registration signature verification failed");
  }
  return signingPub;
}

export async function sealNotification(input: {
  dappId: string;
  to: string;
  notificationId: string;
  timestamp: string;
  content: NotifyContent;
  recipients: VerifiedNotifyRecipient[];
  signer: NotifySigner;
  cipher?: NotifyCipher;
}): Promise<SealedEnvelope[]> {
  if (input.recipients.length === 0 || input.recipients.length > 5) {
    throw new NotifyError("INVALID_REQUEST", "recipients must contain 1..5 devices");
  }
  const cipher = input.cipher ?? hpkeNotifyCipher;
  const contentJson = canonicalContentJson(input.content);
  const parsedContent = JSON.parse(contentJson) as NotifyContent;

  const envelopes: SealedEnvelope[] = [];
  for (const recipient of input.recipients) {
    if (recipient.account !== input.to) {
      throw new NotifyError("INVALID_RECIPIENT_KEY", "recipient account mismatch");
    }
    const sigInput = buildSigInput({
      suite: cipher.suite,
      dappId: input.dappId,
      to: input.to,
      deviceId: recipient.deviceId,
      notificationId: input.notificationId,
      timestamp: input.timestamp,
      signingKeyId: input.signer.keyId,
      contentJson,
    });
    const sigBytes = await input.signer.sign(sigInput);
    if (sigBytes.length !== 64) {
      throw new NotifyError("INVALID_REQUEST", "signer must return a 64-byte Ed25519 signature");
    }
    const outerJson = JSON.stringify({
      content: {
        category: parsedContent.category,
        title: parsedContent.title,
        body: parsedContent.body,
        url: parsedContent.url,
      },
      sig: encodeBase64Url(sigBytes),
    });
    const padded = padPlaintext(encoder.encode(outerJson));
    const info = buildHpkeInfo({
      dappId: input.dappId,
      to: input.to,
      deviceId: recipient.deviceId,
      notificationId: input.notificationId,
      timestamp: input.timestamp,
    });
    const aad = buildHpkeAad({
      suite: cipher.suite,
      dappId: input.dappId,
      to: input.to,
      deviceId: recipient.deviceId,
      notificationId: input.notificationId,
      timestamp: input.timestamp,
      signingKeyId: input.signer.keyId,
    });
    const { enc, ct } = await cipher.seal({
      recipientPublicKey: recipient.x25519PublicKey,
      info,
      aad,
      plaintext: padded,
    });
    envelopes.push({
      v: 1,
      deviceId: recipient.deviceId,
      suite: cipher.suite,
      signingKeyId: input.signer.keyId,
      enc: encodeBase64Url(enc),
      ct: encodeBase64Url(ct),
    });
  }
  return envelopes;
}

export async function openNotification(input: {
  delivered: DeliveredNotification;
  self: { account: string; deviceId: string; x25519PrivateKey: Uint8Array };
  registry: Dapp;
  accountPublicKey: AccountPublicKey;
  cipher?: NotifyCipher;
}): Promise<{
  content: NotifyContent;
  sender: {
    dappId: string;
    name: string;
    account: string;
    domains: string[];
    senderClass: Dapp["senderClass"];
    badge: string;
  };
}> {
  const { delivered, self, registry, accountPublicKey } = input;
  const cipher = input.cipher ?? hpkeNotifyCipher;

  if (delivered.dappId !== registry.dappId) {
    throw new NotifyError("SENDER_UNVERIFIED", "delivered dappId does not match registry");
  }
  const signingPub = verifyApprovedRegistry(registry, accountPublicKey);

  if (delivered.sealed.deviceId !== delivered.deviceId) {
    throw new NotifyError("DECRYPTION_FAILED", "sealed deviceId does not match delivered deviceId");
  }
  if (delivered.sealed.suite !== cipher.suite || delivered.sealed.suite !== NOTIFY_HPKE_SUITE) {
    throw new NotifyError("DECRYPTION_FAILED", "unsupported HPKE suite");
  }

  const enc = decodeBase64Url(delivered.sealed.enc);
  const ct = decodeBase64Url(delivered.sealed.ct);
  if (!enc || !ct) {
    throw new NotifyError("DECRYPTION_FAILED", "malformed base64url enc or ct");
  }

  const info = buildHpkeInfo({
    dappId: delivered.dappId,
    to: delivered.to,
    deviceId: delivered.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
  });
  const aad = buildHpkeAad({
    suite: cipher.suite,
    dappId: delivered.dappId,
    to: delivered.to,
    deviceId: delivered.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
    signingKeyId: delivered.sealed.signingKeyId,
  });

  const padded = await cipher.open({
    recipientPrivateKey: self.x25519PrivateKey,
    enc,
    info,
    aad,
    ct,
  });
  const jsonBytes = unpadPlaintext(padded);

  // Only after successful HPKE open + unpad: verify recipient session & sender signature.
  if (delivered.to !== self.account || delivered.deviceId !== self.deviceId) {
    throw new NotifyError("SENDER_UNVERIFIED", "notification recipient does not match session");
  }
  if (delivered.sealed.signingKeyId !== registry.signingKey.keyId) {
    throw new NotifyError("SENDER_UNVERIFIED", "sealed signingKeyId does not match registry");
  }

  let rawText: string;
  let outer: unknown;
  try {
    rawText = decoder.decode(jsonBytes);
    outer = JSON.parse(rawText);
  } catch (err) {
    throw new NotifyError("DECRYPTION_FAILED", "decrypted payload is not valid UTF-8 JSON", {
      cause: err,
    });
  }
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) {
    throw new NotifyError("DECRYPTION_FAILED", "decrypted outer payload must be an object");
  }
  const outerObj = outer as Record<string, unknown>;
  if (typeof outerObj.sig !== "string" || !outerObj.content) {
    throw new NotifyError("DECRYPTION_FAILED", "decrypted outer payload missing content or sig");
  }

  const contentJson = canonicalContentJson(outerObj.content as NotifyContent);
  const parsedContent = JSON.parse(contentJson) as NotifyContent;
  const expectedOuterText = JSON.stringify({
    content: {
      category: parsedContent.category,
      title: parsedContent.title,
      body: parsedContent.body,
      url: parsedContent.url,
    },
    sig: outerObj.sig,
  });
  const expectedBytes = encoder.encode(expectedOuterText);
  if (expectedBytes.byteLength !== jsonBytes.byteLength) {
    throw new NotifyError("DECRYPTION_FAILED", "non-canonical decrypted outer JSON");
  }
  for (let i = 0; i < expectedBytes.byteLength; i++) {
    if (expectedBytes[i] !== jsonBytes[i]) {
      throw new NotifyError("DECRYPTION_FAILED", "non-canonical decrypted outer JSON");
    }
  }

  const sigBytes = decodeBase64Url(outerObj.sig);
  if (!sigBytes || sigBytes.length !== 64) {
    throw new NotifyError("SENDER_UNVERIFIED", "malformed sender signature");
  }
  const sigInput = buildSigInput({
    suite: cipher.suite,
    dappId: delivered.dappId,
    to: self.account,
    deviceId: self.deviceId,
    notificationId: delivered.notificationId,
    timestamp: delivered.timestamp,
    signingKeyId: delivered.sealed.signingKeyId,
    contentJson,
  });
  if (!verifyEd25519Strict(signingPub, sigInput, sigBytes)) {
    throw new NotifyError("SENDER_UNVERIFIED", "inner sender signature verification failed");
  }

  if (parsedContent.url !== null) {
    validateNotificationUrl(parsedContent.url, registry.domains);
  }

  return {
    content: parsedContent,
    sender: {
      dappId: registry.dappId,
      name: registry.name,
      account: registry.account,
      domains: registry.domains,
      senderClass: registry.senderClass,
      badge: `${registry.name} · approved by Gram`,
    },
  };
}
