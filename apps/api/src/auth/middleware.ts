import type { FastifyReply, FastifyRequest } from "fastify";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { HttpError } from "../errors.js";
import { requireActiveDevice } from "./service.js";
import { verifyAccessToken, type AccessClaims } from "./jwt.js";

declare module "fastify" {
  interface FastifyRequest {
    device?: AccessClaims;
  }
}

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header);
  return match?.[1] ?? null;
}

export function createAuthGuards(db: Database, jwtSecret: string) {
  async function requireAccess(request: FastifyRequest, _reply: FastifyReply) {
    const token = bearerToken(request.headers.authorization);
    if (!token) {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "missing bearer token");
    }
    let claims: AccessClaims;
    try {
      claims = await verifyAccessToken(jwtSecret, token);
    } catch {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "access token is invalid");
    }
    await requireActiveDevice(db, claims.account, claims.devicePk);
    request.device = claims;
  }

  async function optionalAccess(request: FastifyRequest, _reply?: FastifyReply) {
    const token = bearerToken(request.headers.authorization);
    if (!token) return;
    try {
      const claims = await verifyAccessToken(jwtSecret, token);
      await requireActiveDevice(db, claims.account, claims.devicePk);
      request.device = claims;
    } catch {
      request.device = undefined;
    }
  }

  function readRefreshToken(request: FastifyRequest): string {
    const token = bearerToken(request.headers.authorization);
    if (!token) {
      throw new HttpError(401, ErrorCode.UNAUTHORIZED, "missing refresh token");
    }
    return token;
  }

  return { requireAccess, optionalAccess, readRefreshToken };
}
