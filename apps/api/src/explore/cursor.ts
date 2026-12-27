import { ErrorCode } from "@gram/api-client";
import { HttpError } from "../errors.js";

export interface WalletCursor {
  lastActiveAt: string | null;
  account: string;
}

export interface ServerCursor {
  createdAt: string;
  id: string;
}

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

export function decodeWalletCursor(cursor: string): WalletCursor {
  const parsed = decodeJson(cursor);
  if (!parsed || typeof parsed !== "object") malformedCursor();
  const record = parsed as Record<string, unknown>;
  if (typeof record.account !== "string" || record.account.length === 0) malformedCursor();
  if (record.lastActiveAt !== null && typeof record.lastActiveAt !== "string") malformedCursor();
  if (typeof record.lastActiveAt === "string" && Number.isNaN(Date.parse(record.lastActiveAt))) {
    malformedCursor();
  }
  return { lastActiveAt: record.lastActiveAt as string | null, account: record.account };
}

export function decodeServerCursor(cursor: string): ServerCursor {
  const parsed = decodeJson(cursor);
  if (!parsed || typeof parsed !== "object") malformedCursor();
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) malformedCursor();
  if (typeof record.createdAt !== "string" || Number.isNaN(Date.parse(record.createdAt))) {
    malformedCursor();
  }
  return { createdAt: record.createdAt, id: record.id };
}

export function escapeLikePattern(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}
