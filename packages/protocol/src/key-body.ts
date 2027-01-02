import { decodeUtf8, encodeUtf8 } from "./bytes.js";
import { decodeSignatureBase64Url } from "./b64url.js";
import { parseBindingAny, parseRevocationAny, parseRevocationText } from "./binding-text.js";
import { ProtocolError } from "./errors.js";
import { hasExactKeys, isRecord, parseJsonValue } from "./json-object.js";
import type {
  AccountKeyType,
  Bytes,
  DeviceKeyRevokeBody,
  KeyBindingBody,
  KeyRevokeBody,
  WalletKeyRevokeBody,
} from "./types.js";
import { MAX_INLINE_BODY_BYTES } from "./types.js";

const DEVICE_ID = /^[0-9a-f]{16}$/;

function isKeyType(value: unknown): value is AccountKeyType {
  return value === "ed25519" || value === "ecdsa";
}

function signatureOk(sig: unknown, decodedLength?: number): sig is string {
  if (typeof sig !== "string") return false;
  const bytes = decodeSignatureBase64Url(sig);
  if (!bytes || bytes.length === 0) return false;
  if (decodedLength !== undefined && bytes.length !== decodedLength) return false;
  return true;
}

export function encodeKeyBindingBody(body: KeyBindingBody): Bytes {
  if (body.v !== 1 || !isKeyType(body.kt)) {
    throw new ProtocolError("malformed", "key binding v/kt");
  }
  if (!parseBindingAny(body.text)) {
    throw new ProtocolError("malformed", "key binding text is not a canonical link-device message");
  }
  if (!signatureOk(body.sig)) {
    throw new ProtocolError(
      "malformed",
      "key binding sig must be unpadded base64url, not hex or standard base64",
    );
  }
  const json = JSON.stringify({ v: body.v, kt: body.kt, text: body.text, sig: body.sig });
  const bytes = encodeUtf8(json);
  if (bytes.length > MAX_INLINE_BODY_BYTES) {
    throw new ProtocolError("oversize", "key binding body exceeds 6140 bytes");
  }
  return bytes;
}

export function decodeKeyBindingBody(bytes: Bytes): KeyBindingBody | null {
  if (!isInlineKeyBody(bytes)) return null;
  const text = decodeUtf8(bytes);
  if (text === null) return null;
  const parsed = parseJsonValue(text);
  if (!isRecord(parsed) || !hasExactKeys(parsed, ["v", "kt", "text", "sig"])) return null;
  if (parsed.v !== 1 || !isKeyType(parsed.kt)) return null;
  if (typeof parsed.text !== "string" || !parseBindingAny(parsed.text)) return null;
  if (!signatureOk(parsed.sig)) return null;
  const body: KeyBindingBody = { v: 1, kt: parsed.kt, text: parsed.text, sig: parsed.sig };
  if (!sameBytes(bytes, encodeUtf8(JSON.stringify(body)))) return null;
  return body;
}

export function encodeKeyRevokeBody(body: KeyRevokeBody): Bytes {
  if (body.v !== 1) throw new ProtocolError("malformed", "key revoke v");
  const textOk = body.by === "wallet" ? Boolean(parseRevocationAny(body.text)) : Boolean(parseRevocationText(body.text));
  if (!textOk) {
    throw new ProtocolError("malformed", "key revoke text is not a canonical revocation message");
  }
  let json: string;
  if (body.by === "wallet") {
    if (!isKeyType(body.kt) || !signatureOk(body.sig)) {
      throw new ProtocolError("malformed", "wallet key revoke kt/sig");
    }
    json = JSON.stringify({ v: 1, by: "wallet", kt: body.kt, text: body.text, sig: body.sig });
  } else if (body.by === "device") {
    if (!DEVICE_ID.test(body.signerDeviceId) || !signatureOk(body.sig, 64)) {
      throw new ProtocolError("malformed", "device key revoke signer/sig");
    }
    json = JSON.stringify({
      v: 1,
      by: "device",
      signerDeviceId: body.signerDeviceId,
      text: body.text,
      sig: body.sig,
    });
  } else {
    const exhaustive: never = body;
    throw new ProtocolError("malformed", `key revoke by ${(exhaustive as KeyRevokeBody).by}`);
  }
  const bytes = encodeUtf8(json);
  if (bytes.length > MAX_INLINE_BODY_BYTES) {
    throw new ProtocolError("oversize", "key revoke body exceeds 6140 bytes");
  }
  return bytes;
}

export function decodeKeyRevokeBody(bytes: Bytes): KeyRevokeBody | null {
  if (!isInlineKeyBody(bytes)) return null;
  const text = decodeUtf8(bytes);
  if (text === null) return null;
  const parsed = parseJsonValue(text);
  if (!isRecord(parsed) || parsed.v !== 1) return null;
  if (parsed.by === "wallet") {
    if (!hasExactKeys(parsed, ["v", "by", "kt", "text", "sig"])) return null;
    if (!isKeyType(parsed.kt)) return null;
    if (typeof parsed.text !== "string" || !parseRevocationAny(parsed.text)) return null;
    if (!signatureOk(parsed.sig)) return null;
    const body: WalletKeyRevokeBody = {
      v: 1,
      by: "wallet",
      kt: parsed.kt,
      text: parsed.text,
      sig: parsed.sig,
    };
    if (!sameBytes(bytes, encodeUtf8(JSON.stringify(body)))) return null;
    return body;
  }
  if (parsed.by === "device") {
    if (!hasExactKeys(parsed, ["v", "by", "signerDeviceId", "text", "sig"])) return null;
    if (typeof parsed.signerDeviceId !== "string" || !DEVICE_ID.test(parsed.signerDeviceId))
      return null;
    if (typeof parsed.text !== "string" || !parseRevocationText(parsed.text)) return null;
    if (!signatureOk(parsed.sig, 64)) return null;
    const body: DeviceKeyRevokeBody = {
      v: 1,
      by: "device",
      signerDeviceId: parsed.signerDeviceId,
      text: parsed.text,
      sig: parsed.sig,
    };
    if (!sameBytes(bytes, encodeUtf8(JSON.stringify(body)))) return null;
    return body;
  }
  return null;
}

function isInlineKeyBody(bytes: Bytes): boolean {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length === 0 ||
    bytes.length > MAX_INLINE_BODY_BYTES
  ) {
    return false;
  }
  return !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf);
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}
