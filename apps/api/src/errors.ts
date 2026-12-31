import type { FastifyReply } from "fastify";
import { ErrorCode, isAccountId } from "@gram/api-client";
import { ZodError } from "zod";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  declare retryAt?: number;

  constructor(status: number, code: string, message: string, retryAt?: number) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

export function retryAfterSeconds(resetAt: number, now = Date.now()): number {
  return Math.max(1, Math.ceil((resetAt - now) / 1000));
}

export function nextUtcMidnight(now = Date.now()): number {
  const day = 24 * 60 * 60 * 1000;
  return (Math.floor(now / day) + 1) * day;
}

export function utcDayEnd(day: string): number {
  return Date.parse(day + "T00:00:00.000Z") + 24 * 60 * 60 * 1000;
}

export function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ error: { code, message } });
}

function mentionsAccount(error: ZodError): boolean {
  return error.issues.some((issue) => {
    const path = issue.path.map(String);
    if (path.includes("account") || path.includes("Account") || path.includes("peer") || path.includes("accounts")) return true;
    if (path.includes("tokenId") || path.includes("accountOrHandle")) return true;
    if (path.includes("members") || path.includes("add") || path.includes("remove")) return true;
    return /account must be 0\.0/.test(issue.message);
  });
}

export function zodToHttpError(error: ZodError, raw: unknown): HttpError {
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    for (const key of ["account", "peer", "tokenId", "toAccount"]) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0 && !isAccountId(value)) {
        return new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
      }
    }
    for (const key of ["accounts", "members", "add", "remove"]) {
      const value = record[key];
      if (
        Array.isArray(value) &&
        value.some((item) => typeof item === "string" && !isAccountId(item))
      ) {
        return new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
      }
    }
  }
  if (mentionsAccount(error)) {
    return new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
  }
  const first = error.issues[0];
  return new HttpError(400, ErrorCode.INVALID_REQUEST, first?.message ?? "invalid request");
}
