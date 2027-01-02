import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ErrorBodySchema,
  WalletSigninChallengeRequestSchema,
  WalletSigninChallengeResponseSchema,
  WalletSigninVerifyRequestSchema,
  WalletSigninVerifyResponseSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiConfig } from "../config.js";
import type { ApiRuntime } from "../runtime.js";
import { rateLimiter } from "../rate-limit.js";
import { PREPARE_RATE_LIMIT_PER_IP } from "./devices.js";
import {
  createWalletSigninChallenge,
  verifyWalletSignin,
  walletSigninFailureReason,
} from "../auth/wallet-signin.js";

export const walletSigninRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
  config: ApiConfig;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    "/v1/auth/wallet/challenge",
    {
      schema: {
        body: WalletSigninChallengeRequestSchema,
        response: { 200: WalletSigninChallengeResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      // Shared topic-creation budget with /v1/devices/prepare. The account budget is per source,
      // so one caller cannot lock the account out for other sources.
      rateLimiter.hit(`prepare:ip:${request.ip}`, PREPARE_RATE_LIMIT_PER_IP, 60 * 60 * 1000);
      rateLimiter.hit("wallet-signin-challenge-account:" + request.ip + ":" + request.body.account, 20, 60 * 60 * 1000);
      return createWalletSigninChallenge(opts.db, opts.runtime, opts.config.walletSigninDomain, request.body);
    },
  );

  typed.post(
    "/v1/auth/wallet/verify",
    {
      schema: {
        body: WalletSigninVerifyRequestSchema,
        response: { 200: WalletSigninVerifyResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit("wallet-signin-verify-ip:" + request.ip, 20, 60_000);
      rateLimiter.hit("wallet-signin-verify-account:" + request.ip + ":" + request.body.account, 20, 60_000);
      try {
        return await verifyWalletSignin(
          opts.db,
          opts.runtime,
          opts.jwtSecret,
          opts.config.walletSigninDomain,
          request.body,
        );
      } catch (error) {
        const reason = walletSigninFailureReason(error);
        if (reason !== null) request.log.info({ reason }, "wallet sign-in failed");
        throw error;
      }
    },
  );
};
