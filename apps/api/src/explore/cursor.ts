import { ErrorCode, isAccountId } from "@gram/api-client";
import { HttpError } from "../errors.js";

export interface WalletCursor {
  lastActiveAt: string | null;
  account: string;
}

export interface ServerCursor {
  createdAt: string;
  id: string;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SERVER_ID = /^[\x21-\x7E]{1,128}$/;

function malformedCursor(): never {
  throw new HttpError(400, ErrorCode.INVALID_REQUEST, "malformed cursor");
}

export function encodeCursor(payload: WalletCursor | ServerCursor): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeJson(cursor: string): unknown {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    return JSON.parse(json) as unknown;
  } catch {
    malformedCursor();
  }
}

function asRecord(parsed: unknown): Record<string, unknown> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) malformedCursor();
  return parsed as Record<string, unknown>;
}

export function isIsoUtcTimestamp(value: string): boolean {
  if (!ISO_UTC.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const date = new Date(parsed);
  if (Number.isNaN(date.getTime())) return false;
  const year = date.getUTCFullYear();
  return year >= 1970 && year <= 9999;
}

export function isServerCursorId(value: string): boolean {
  return SERVER_ID.test(value);
}

export function decodeWalletCursor(cursor: string): WalletCursor {
  const record = asRecord(decodeJson(cursor));
  if (typeof record.account !== "string" || !isAccountId(record.account)) malformedCursor();
  if (record.lastActiveAt !== null && typeof record.lastActiveAt !== "string") malformedCursor();
  if (typeof record.lastActiveAt === "string" && !isIsoUtcTimestamp(record.lastActiveAt)) {
    malformedCursor();
  }
  return { lastActiveAt: record.lastActiveAt as string | null, account: record.account };
}

export function decodeServerCursor(cursor: string): ServerCursor {
  const record = asRecord(decodeJson(cursor));
  if (typeof record.id !== "string" || !isServerCursorId(record.id)) malformedCursor();
  if (typeof record.createdAt !== "string" || !isIsoUtcTimestamp(record.createdAt)) {
    malformedCursor();
  }
  return { createdAt: record.createdAt, id: record.id };
}

export function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
