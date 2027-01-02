import { ErrorCode } from "@gram/api-client";
import { WALLET_SIGNIN_AUTH_TTL_MS, type ParsedRevocation } from "@gram/protocol";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";

const V2_REVOCATION_FUTURE_SKEW_MS = 60_000;

/**
 * v2 revocations must be wallet-signed for this deployment's sign-in domain.
 * They expire after the same five-minute window as v2 sign-in challenges;
 * issued-at may be at most one minute ahead of the server clock.
 * v1 revocations keep their existing rules. Historical stored revocations are
 * not rechecked, because this policy applies only when accepting a new request.
 */
export function assertRevocationPolicy(
  runtime: ApiRuntime,
  by: string,
  parsed: ParsedRevocation | null,
): void {
  if (!parsed || parsed.version !== 2) return;
  const allowedDomains = runtime.walletSigninDomain ? [runtime.walletSigninDomain] : [];
  if (by !== "wallet" || !allowedDomains.includes(parsed.domain)) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      "v2 revocation must be wallet-signed for this deployment's domain",
    );
  }
  const now = Date.now();
  const issued = Date.parse(parsed.issuedAt);
  const expires = Date.parse(parsed.authExpiresAt);
  if (
    !Number.isFinite(issued) ||
    !Number.isFinite(expires) ||
    issued > now + V2_REVOCATION_FUTURE_SKEW_MS ||
    now >= issued + WALLET_SIGNIN_AUTH_TTL_MS ||
    now >= expires ||
    expires !== issued + WALLET_SIGNIN_AUTH_TTL_MS
  ) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "v2 revocation is expired or has invalid timestamps");
  }
}
