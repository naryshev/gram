import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  AuthChallengeRequestSchema,
  AuthChallengeResponseSchema,
  AuthLogoutResponseSchema,
  AuthRefreshResponseSchema,
  AuthTokenRequestSchema,
  AuthTokenResponseSchema,
  ErrorBodySchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { createAuthGuards } from "../auth/middleware.js";
import {
  exchangeToken,
  issueChallenge,
  logoutSession,
  refreshAccessToken,
} from "../auth/service.js";
import { rateLimiter } from "../rate-limit.js";

export const authRoutes: FastifyPluginAsync<{ db: Database; jwtSecret: string }> = async (
  app,
  opts,
) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/auth/challenge",
    {
      schema: {
        body: AuthChallengeRequestSchema,
        response: { 200: AuthChallengeResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`challenge:${request.ip}`, 20, 60_000);
      rateLimiter.hit(`challenge-acct:${request.body.account}`, 20, 60_000);
      const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
      return issueChallenge(opts.db, request.body.account, request.body.devicePk, origin);
    },
  );

  typed.post(
    "/v1/auth/token",
    {
      preHandler: async (request) => {
        rateLimiter.hit(`auth-token:${request.ip}`, 20, 60_000);
      },
      schema: {
        body: AuthTokenRequestSchema,
        response: { 200: AuthTokenResponseSchema, 400: ErrorBodySchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`auth-token-acct:${request.body.account}`, 20, 60_000);
      const tokens = await exchangeToken(opts.db, opts.jwtSecret, request.body);
      return { access: tokens.access, refresh: tokens.refresh };
    },
  );

  typed.post(
    "/v1/auth/refresh",
    {
      schema: {
        response: { 200: AuthRefreshResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`auth-refresh:${request.ip}`, 30, 60_000);
      const refresh = guards.readRefreshToken(request);
      return refreshAccessToken(opts.db, opts.jwtSecret, refresh);
    },
  );

  typed.post(
    "/v1/auth/logout",
    {
      schema: {
        response: { 200: AuthLogoutResponseSchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`auth-logout:${request.ip}`, 30, 60_000);
      const token = guards.readRefreshToken(request);
      return logoutSession(opts.db, opts.jwtSecret, token);
    },
  );
};
