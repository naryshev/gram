import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  ACCESS_AUDIENCE,
  JWT_ISSUER,
  REFRESH_AUDIENCE,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from "../src/auth/jwt.js";

const secret = "unit-test-jwt-secret-value-32b!!";
const claims = {
  account: "0.0.12345",
  deviceId: "139e3940e64b5491",
  devicePk: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
};

describe("jwt", () => {
  it("round-trips access and refresh tokens with issuer and audience", async () => {
    const access = await signAccessToken(secret, claims);
    const refresh = await signRefreshToken(secret, { ...claims, jti: "refresh-id" });
    await expect(verifyAccessToken(secret, access)).resolves.toEqual(claims);
    await expect(verifyRefreshToken(secret, refresh)).resolves.toMatchObject({
      ...claims,
      jti: "refresh-id",
    });
  });

  it("rejects an access token on the refresh verifier and the reverse", async () => {
    const access = await signAccessToken(secret, claims);
    const refresh = await signRefreshToken(secret, { ...claims, jti: "refresh-id" });
    await expect(verifyRefreshToken(secret, access)).rejects.toThrow();
    await expect(verifyAccessToken(secret, refresh)).rejects.toThrow();
  });

  it("rejects a token whose subject does not match the account claim", async () => {
    const token = await new SignJWT({
      acct: claims.account,
      did: claims.deviceId,
      dpk: claims.devicePk,
      typ: "access",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(JWT_ISSUER)
      .setAudience(ACCESS_AUDIENCE)
      .setSubject("0.0.999")
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(new TextEncoder().encode(secret));
    await expect(verifyAccessToken(secret, token)).rejects.toThrow(/subject/);
  });

  it("rejects a refresh token presented with the access audience", async () => {
    const token = await new SignJWT({
      acct: claims.account,
      did: claims.deviceId,
      dpk: claims.devicePk,
      typ: "refresh",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(JWT_ISSUER)
      .setAudience(ACCESS_AUDIENCE)
      .setSubject(claims.account)
      .setJti("refresh-id")
      .setIssuedAt()
      .setExpirationTime("7d")
      .sign(new TextEncoder().encode(secret));
    await expect(verifyRefreshToken(secret, token)).rejects.toThrow();
    expect(REFRESH_AUDIENCE).toBe("gram:refresh");
  });
});
