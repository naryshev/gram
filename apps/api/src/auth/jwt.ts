import { isAccountId } from "@gram/api-client";
import { SignJWT, jwtVerify } from "jose";

export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60;
export const JWT_ISSUER = "gram-api";
export const ACCESS_AUDIENCE = "gram:access";
export const REFRESH_AUDIENCE = "gram:refresh";

export interface AccessClaims {
  account: string;
  deviceId: string;
  devicePk: string;
}

export interface RefreshClaims extends AccessClaims {
  jti: string;
}

function secretKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

export async function signAccessToken(secret: string, claims: AccessClaims): Promise<string> {
  return new SignJWT({
    acct: claims.account,
    did: claims.deviceId,
    dpk: claims.devicePk,
    typ: "access",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(JWT_ISSUER)
    .setAudience(ACCESS_AUDIENCE)
    .setSubject(claims.account)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TTL_SECONDS}s`)
    .sign(secretKey(secret));
}

export async function signRefreshToken(secret: string, claims: RefreshClaims): Promise<string> {
  return new SignJWT({
    acct: claims.account,
    did: claims.deviceId,
    dpk: claims.devicePk,
    typ: "refresh",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(JWT_ISSUER)
    .setAudience(REFRESH_AUDIENCE)
    .setSubject(claims.account)
    .setJti(claims.jti)
    .setIssuedAt()
    .setExpirationTime(`${REFRESH_TTL_SECONDS}s`)
    .sign(secretKey(secret));
}

async function verifyTyped(
  secret: string,
  token: string,
  typ: "access" | "refresh",
): Promise<RefreshClaims> {
  const audience = typ === "access" ? ACCESS_AUDIENCE : REFRESH_AUDIENCE;
  const { payload } = await jwtVerify(token, secretKey(secret), {
    algorithms: ["HS256"],
    issuer: JWT_ISSUER,
    audience,
    requiredClaims: ["exp", "iat", "sub"],
  });
  if (payload.typ !== typ) throw new Error("wrong token type");
  if (
    typeof payload.acct !== "string" ||
    typeof payload.did !== "string" ||
    typeof payload.dpk !== "string" ||
    typeof payload.sub !== "string"
  ) {
    throw new Error("malformed token");
  }
  if (payload.sub !== payload.acct) {
    throw new Error("token subject does not match account");
  }
  if (!isAccountId(payload.acct)) {
    throw new Error("token account must be 0.0.<num>");
  }
  return {
    account: payload.acct,
    deviceId: payload.did,
    devicePk: payload.dpk,
    jti: typeof payload.jti === "string" ? payload.jti : "",
  };
}

export async function verifyAccessToken(secret: string, token: string): Promise<AccessClaims> {
  const claims = await verifyTyped(secret, token, "access");
  return { account: claims.account, deviceId: claims.deviceId, devicePk: claims.devicePk };
}

export async function verifyRefreshToken(secret: string, token: string): Promise<RefreshClaims> {
  const claims = await verifyTyped(secret, token, "refresh");
  if (claims.jti.length === 0) throw new Error("refresh token missing jti");
  return claims;
}
