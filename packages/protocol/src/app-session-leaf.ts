import { copyBytes, decodeUtf8, encodeUtf8 } from "./bytes.js";
import { ProtocolError } from "./errors.js";
import {
  parseAppSessionIdentity,
  parseDeviceIdentity,
  type AppSessionIdentity,
} from "./app-session-identity.js";
import {
  appSessionRenewalPreservesGrant,
  parseAppSessionGrantText,
  type AppSessionGrantFields,
} from "./app-session-text.js";
import type { Bytes } from "./types.js";

/**
 * Private-use LeafNode extension carrying `/ses:` grants, grantor signatures, and PoP.
 * `0xff01` is the existing GroupContext policy extension.
 */
export const APP_SESSION_GRANT_EXTENSION_TYPE = 0xff02;

/**
 * Reserved GroupContext extension for the authenticated app tag and distributed
 * revocations. Codec ships in a later PR; this constant only claims the number.
 */
export const APP_SESSION_GROUP_EXTENSION_TYPE = 0xff03;

export const APP_SESSION_LEAF_EXTENSION_VERSION = 1;
export const APP_SESSION_LEAF_MAX_GRANTS = 16;
export const APP_SESSION_MAX_SIGNATURE_BYTES = 256;
export const APP_SESSION_POP_BYTES = 64;
export const APP_SESSION_DEVICE_SIGNATURE_BYTES = 64;

export interface AppSessionLeafGrant {
  grantText: string;
  grant: AppSessionGrantFields;
  signature: Bytes;
  pop: Bytes;
}

export interface AppSessionLeafExtension {
  grants: AppSessionLeafGrant[];
}

export interface LeafExtensionView {
  extensionType: number;
  extensionData: Bytes;
}

export type AppSessionLeafValidation =
  | { kind: "device" }
  | { kind: "session"; identity: AppSessionIdentity; extension: AppSessionLeafExtension };

function readU16be(bytes: Bytes, offset: number): number | null {
  if (offset < 0 || offset + 2 > bytes.length) return null;
  const hi = bytes[offset];
  const lo = bytes[offset + 1];
  if (hi === undefined || lo === undefined) return null;
  return (hi << 8) | lo;
}

function writeU16be(bytes: Bytes, offset: number, value: number): void {
  bytes[offset] = (value >>> 8) & 0xff;
  bytes[offset + 1] = value & 0xff;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function grantBytes(text: string): Bytes {
  return encodeUtf8(text);
}

function signatureLengthOk(grant: AppSessionGrantFields, signature: Bytes): boolean {
  if (!(signature instanceof Uint8Array) || signature.length === 0) return false;
  if (signature.length > APP_SESSION_MAX_SIGNATURE_BYTES) return false;
  if (grant.grantor !== "wallet" && signature.length !== APP_SESSION_DEVICE_SIGNATURE_BYTES) {
    return false;
  }
  return true;
}

function popLengthOk(pop: Bytes): boolean {
  return pop instanceof Uint8Array && pop.length === APP_SESSION_POP_BYTES;
}

function leafGrantError(entry: {
  grantText: string;
  signature: Bytes;
  pop: Bytes;
}): string | null {
  const grant = parseAppSessionGrantText(entry.grantText);
  if (!grant) return "leaf grant text is not a canonical app-session grant";
  if (!signatureLengthOk(grant, entry.signature)) {
    return "leaf grant signature length is invalid for its grantor";
  }
  if (!popLengthOk(entry.pop)) return "leaf sessionPop must be 64 bytes";
  return null;
}

function encodeGrantEntry(entry: {
  grantText: string;
  signature: Bytes;
  pop: Bytes;
}): Bytes {
  const text = grantBytes(entry.grantText);
  const out = new Uint8Array(2 + text.length + 2 + entry.signature.length + APP_SESSION_POP_BYTES);
  writeU16be(out, 0, text.length);
  out.set(text, 2);
  const sigLenOffset = 2 + text.length;
  writeU16be(out, sigLenOffset, entry.signature.length);
  out.set(entry.signature, sigLenOffset + 2);
  out.set(entry.pop, sigLenOffset + 2 + entry.signature.length);
  return out;
}

function validateGrantSequence(grants: readonly AppSessionLeafGrant[]): string | null {
  if (grants.length < 1 || grants.length > APP_SESSION_LEAF_MAX_GRANTS) {
    return "leaf extension must carry 1 to 16 grants";
  }
  const first = grants[0];
  if (!first) return "leaf extension must carry 1 to 16 grants";
  if (first.grant.purpose !== "new") return "first leaf grant must have purpose new";
  for (let i = 1; i < grants.length; i++) {
    const previous = grants[i - 1];
    const current = grants[i];
    if (!previous || !current) return "leaf grant sequence is incomplete";
    if (!appSessionRenewalPreservesGrant(previous.grant, current.grant)) {
      return "renewal grant does not preserve first-issued-at, account, app, origin, and session key";
    }
  }
  return null;
}

/**
 * Deterministic encoding of grant, signature, and PoP:
 * `u8 version=1 || u8 count || count × (u16be grantLen || grant || u16be sigLen || sig || pop[64])`.
 * No trailing bytes.
 */
export function encodeAppSessionLeafExtension(input: {
  grants: ReadonlyArray<{ grantText: string; signature: Bytes; pop: Bytes }>;
}): Bytes {
  if (input.grants.length < 1 || input.grants.length > APP_SESSION_LEAF_MAX_GRANTS) {
    throw new ProtocolError("malformed", "leaf extension must carry 1 to 16 grants");
  }
  const parsed: AppSessionLeafGrant[] = [];
  const parts: Bytes[] = [];
  let total = 2;
  for (const entry of input.grants) {
    const error = leafGrantError(entry);
    if (error) throw new ProtocolError("malformed", error);
    const grant = parseAppSessionGrantText(entry.grantText);
    if (!grant) throw new ProtocolError("malformed", "leaf grant text is not a canonical app-session grant");
    parsed.push({
      grantText: entry.grantText,
      grant,
      signature: copyBytes(entry.signature),
      pop: copyBytes(entry.pop),
    });
    const encoded = encodeGrantEntry(entry);
    parts.push(encoded);
    total += encoded.length;
  }
  const sequenceError = validateGrantSequence(parsed);
  if (sequenceError) throw new ProtocolError("malformed", sequenceError);
  const out = new Uint8Array(total);
  out[0] = APP_SESSION_LEAF_EXTENSION_VERSION;
  out[1] = parsed.length;
  let offset = 2;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function decodeAppSessionLeafExtension(bytes: Bytes): AppSessionLeafExtension | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 2) return null;
  if (bytes[0] !== APP_SESSION_LEAF_EXTENSION_VERSION) return null;
  const count = bytes[1];
  if (count === undefined || count < 1 || count > APP_SESSION_LEAF_MAX_GRANTS) return null;
  const grants: AppSessionLeafGrant[] = [];
  let offset = 2;
  for (let i = 0; i < count; i++) {
    const grantLen = readU16be(bytes, offset);
    if (grantLen === null || grantLen < 1) return null;
    offset += 2;
    if (offset + grantLen > bytes.length) return null;
    const grantText = decodeUtf8(copyBytes(bytes, offset, offset + grantLen));
    if (grantText === null) return null;
    offset += grantLen;
    const sigLen = readU16be(bytes, offset);
    if (sigLen === null || sigLen < 1 || sigLen > APP_SESSION_MAX_SIGNATURE_BYTES) return null;
    offset += 2;
    if (offset + sigLen + APP_SESSION_POP_BYTES > bytes.length) return null;
    const signature = copyBytes(bytes, offset, offset + sigLen);
    offset += sigLen;
    const pop = copyBytes(bytes, offset, offset + APP_SESSION_POP_BYTES);
    offset += APP_SESSION_POP_BYTES;
    const grant = parseAppSessionGrantText(grantText);
    if (!grant) return null;
    if (!signatureLengthOk(grant, signature) || !popLengthOk(pop)) return null;
    grants.push({ grantText, grant, signature, pop });
  }
  if (offset !== bytes.length) return null;
  if (validateGrantSequence(grants)) return null;
  try {
    const encoded = encodeAppSessionLeafExtension({
      grants: grants.map((entry) => ({
        grantText: entry.grantText,
        signature: entry.signature,
        pop: entry.pop,
      })),
    });
    if (!sameBytes(encoded, bytes)) return null;
  } catch {
    return null;
  }
  return { grants };
}

function grantExtensionIndexes(extensions: readonly LeafExtensionView[]): number[] {
  const indexes: number[] = [];
  for (let i = 0; i < extensions.length; i++) {
    const extension = extensions[i];
    if (extension && extension.extensionType === APP_SESSION_GRANT_EXTENSION_TYPE) {
      indexes.push(i);
    }
  }
  return indexes;
}

/**
 * ts-mls 2.0.0 keeps unknown extensions as raw bytes and does not reject them.
 * A `/ses:` leaf must carry exactly one grant extension whose bytes decode with
 * no trailing data. A `/dev:` leaf must carry none. Duplicates are rejected.
 */
export function validateAppSessionLeafExtensions(
  identity: string,
  extensions: readonly LeafExtensionView[],
): AppSessionLeafValidation | null {
  if (!Array.isArray(extensions)) return null;
  for (const extension of extensions) {
    if (!extension || typeof extension.extensionType !== "number") return null;
    if (!(extension.extensionData instanceof Uint8Array)) return null;
  }
  const grantIndexes = grantExtensionIndexes(extensions);
  const session = parseAppSessionIdentity(identity);
  if (session) {
    if (grantIndexes.length !== 1) return null;
    const index = grantIndexes[0];
    if (index === undefined) return null;
    const extension = extensions[index];
    if (!extension) return null;
    const decoded = decodeAppSessionLeafExtension(extension.extensionData);
    if (!decoded) return null;
    for (const entry of decoded.grants) {
      if (entry.grant.account !== session.account) return null;
      if (entry.grant.appId !== session.dappId) return null;
      if (entry.grant.sessionId !== session.sessionId) return null;
      if (entry.grant.network !== session.network) return null;
    }
    return { kind: "session", identity: session, extension: decoded };
  }
  if (parseDeviceIdentity(identity)) {
    if (grantIndexes.length !== 0) return null;
    return { kind: "device" };
  }
  return null;
}
