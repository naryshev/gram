import { decodeUtf8, encodeUtf8 } from "./bytes.js";
import { decodeBase64Url } from "./b64url.js";
import { hasExactKeys, isRecord, parseJsonValue } from "./json-object.js";
import { ProtocolError } from "./errors.js";
import type { Bytes } from "./types.js";
import { MAX_BLOB_ATTACHMENT } from "./types.js";

/** Closed §6.3 `ctl` op list. */
export const CtlOp = {
  leave: "leave",
  rename: "rename",
  policyUpdate: "policy.update",
} as const;

export type CtlOp = (typeof CtlOp)[keyof typeof CtlOp];

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type AppMessage =
  | { v: 1; t: "text"; id: string; body: string; re: string | null }
  | { v: 1; t: "edit"; id: string; target: string; body: string }
  | { v: 1; t: "delete"; id: string; target: string }
  | { v: 1; t: "react"; id: string; target: string; emoji: string }
  | {
      v: 1;
      t: "attach";
      id: string;
      blob: string;
      key: string;
      nonce: string;
      ct_sha256: string;
      size: number;
      mime: string;
      name: string;
      caption?: string;
    }
  | { v: 1; t: "ctl"; id: string; op: CtlOp };

const PAD = 128;

/** UTF-8 JSON, then trailing spaces to a multiple of 128 bytes. §6.3. */
export function encodeAppMessage(message: AppMessage): Bytes {
  const json = canonicalAppJson(message);
  const raw = encodeUtf8(json);
  const pad = (PAD - (raw.length % PAD)) % PAD;
  const out = new Uint8Array(raw.length + pad);
  out.set(raw);
  if (pad > 0) out.fill(0x20, raw.length);
  return out;
}

export function decodeAppMessage(bytes: Bytes): AppMessage | null {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length % PAD !== 0) return null;
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0x20) end -= 1;
  if (end === 0) return null;
  const text = decodeUtf8(bytes.subarray(0, end));
  if (text === null) return null;
  const parsed = parseJsonValue(text);
  const message = appMessageFromJson(parsed);
  if (!message) return null;
  const canonical = encodeAppMessage(message);
  if (canonical.length !== bytes.length) return null;
  for (let i = 0; i < bytes.length; i++) {
    if (canonical[i] !== bytes[i]) return null;
  }
  return message;
}

function canonicalAppJson(message: AppMessage): string {
  if (!isAppMessage(message)) {
    throw new ProtocolError("malformed", "application message");
  }
  switch (message.t) {
    case "text":
      return JSON.stringify({
        v: 1,
        t: "text",
        id: message.id,
        body: message.body,
        re: message.re,
      });
    case "edit":
      return JSON.stringify({
        v: 1,
        t: "edit",
        id: message.id,
        target: message.target,
        body: message.body,
      });
    case "delete":
      return JSON.stringify({ v: 1, t: "delete", id: message.id, target: message.target });
    case "react":
      return JSON.stringify({
        v: 1,
        t: "react",
        id: message.id,
        target: message.target,
        emoji: message.emoji,
      });
    case "attach": {
      const base = {
        v: 1 as const,
        t: "attach" as const,
        id: message.id,
        blob: message.blob,
        key: message.key,
        nonce: message.nonce,
        ct_sha256: message.ct_sha256,
        size: message.size,
        mime: message.mime,
        name: message.name,
      };
      return JSON.stringify(
        message.caption === undefined ? base : { ...base, caption: message.caption },
      );
    }
    case "ctl":
      return JSON.stringify({ v: 1, t: "ctl", id: message.id, op: message.op });
    default: {
      const exhaustive: never = message;
      throw new ProtocolError("malformed", `application message ${(exhaustive as AppMessage).t}`);
    }
  }
}

function appMessageFromJson(value: unknown): AppMessage | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.t !== "string") return null;
  if (typeof value.id !== "string" || !UUID_V7.test(value.id)) return null;
  switch (value.t) {
    case "text": {
      if (!hasExactKeys(value, ["v", "t", "id", "body", "re"])) return null;
      if (typeof value.body !== "string" || encodeUtf8(value.body).length > 2048) return null;
      if (value.re !== null && typeof value.re !== "string") return null;
      return { v: 1, t: "text", id: value.id, body: value.body, re: value.re };
    }
    case "edit": {
      if (!hasExactKeys(value, ["v", "t", "id", "target", "body"])) return null;
      if (typeof value.target !== "string" || typeof value.body !== "string") return null;
      return { v: 1, t: "edit", id: value.id, target: value.target, body: value.body };
    }
    case "delete": {
      if (!hasExactKeys(value, ["v", "t", "id", "target"])) return null;
      if (typeof value.target !== "string") return null;
      return { v: 1, t: "delete", id: value.id, target: value.target };
    }
    case "react": {
      if (!hasExactKeys(value, ["v", "t", "id", "target", "emoji"])) return null;
      if (
        typeof value.target !== "string" ||
        typeof value.emoji !== "string" ||
        value.emoji.length === 0
      ) {
        return null;
      }
      return { v: 1, t: "react", id: value.id, target: value.target, emoji: value.emoji };
    }
    case "attach": {
      const keys = Object.keys(value);
      const withCaption = keys.includes("caption");
      if (
        !hasExactKeys(
          value,
          withCaption
            ? [
                "v",
                "t",
                "id",
                "blob",
                "key",
                "nonce",
                "ct_sha256",
                "size",
                "mime",
                "name",
                "caption",
              ]
            : ["v", "t", "id", "blob", "key", "nonce", "ct_sha256", "size", "mime", "name"],
        )
      ) {
        return null;
      }
      if (
        typeof value.blob !== "string" ||
        decodeBase64Url(value.blob)?.length !== 16 ||
        typeof value.key !== "string" ||
        decodeBase64Url(value.key)?.length !== 32 ||
        typeof value.nonce !== "string" ||
        decodeBase64Url(value.nonce)?.length !== 24 ||
        typeof value.ct_sha256 !== "string" ||
        decodeBase64Url(value.ct_sha256)?.length !== 32 ||
        typeof value.size !== "number" ||
        !Number.isSafeInteger(value.size) ||
        value.size < 0 ||
        value.size > MAX_BLOB_ATTACHMENT ||
        typeof value.mime !== "string" ||
        value.mime.length === 0 ||
        typeof value.name !== "string" ||
        value.name.length === 0
      ) {
        return null;
      }
      if (withCaption && typeof value.caption !== "string") return null;
      return {
        v: 1,
        t: "attach",
        id: value.id,
        blob: value.blob,
        key: value.key,
        nonce: value.nonce,
        ct_sha256: value.ct_sha256,
        size: value.size,
        mime: value.mime,
        name: value.name,
        ...(withCaption ? { caption: value.caption as string } : {}),
      };
    }
    case "ctl": {
      if (!hasExactKeys(value, ["v", "t", "id", "op"])) return null;
      if (
        value.op !== CtlOp.leave &&
        value.op !== CtlOp.rename &&
        value.op !== CtlOp.policyUpdate
      ) {
        return null;
      }
      return { v: 1, t: "ctl", id: value.id, op: value.op };
    }
    default:
      return null;
  }
}

function isAppMessage(message: AppMessage): boolean {
  return appMessageFromJson(message) !== null;
}
