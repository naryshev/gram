import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ErrorBodySchema,
  KeyPackagesClaimBatchRequestSchema,
  KeyPackagesClaimBatchResponseSchema,
  KeyPackagesClaimRequestSchema,
  KeyPackagesClaimResponseSchema,
  KeyPackagesCountResponseSchema,
  KeyPackagesPutRequestSchema,
  KeyPackagesPutResponseSchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import {
  claimKeyPackage,
  claimKeyPackageBatch,
  countKeyPackages,
  putKeyPackages,
} from "../keypackages/service.js";

export const keyPackageRoutes: FastifyPluginAsync<{ db: Database; jwtSecret: string }> = async (
  app,
  opts,
) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.put(
    "/v1/keypackages",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: KeyPackagesPutRequestSchema,
        response: { 200: KeyPackagesPutResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(
        `keypackages-put:${JSON.stringify([request.device!.account, request.device!.deviceId])}`,
        120,
        60_000,
      );
      return putKeyPackages(
        opts.db,
        request.device!.account,
        request.device!.deviceId,
        request.body.packages,
        request.body.lastResort === true,
      );
    },
  );

  typed.post(
    "/v1/keypackages/claim",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: KeyPackagesClaimRequestSchema,
        response: { 200: KeyPackagesClaimResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`claim:${request.device!.deviceId}`, 120, 60_000);
      return claimKeyPackage(opts.db, request.body.account, request.body.deviceId);
    },
  );

  typed.post(
    "/v1/keypackages/claim-batch",
    {
      preHandler: guards.requireAccess,
      schema: {
        body: KeyPackagesClaimBatchRequestSchema,
        response: { 200: KeyPackagesClaimBatchResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`claim-batch:${request.device!.deviceId}`, 10, 60_000);
      return claimKeyPackageBatch(opts.db, request.body.accounts);
    },
  );

  typed.get(
    "/v1/keypackages/count",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: KeyPackagesCountResponseSchema } },
    },
    async (request) => countKeyPackages(opts.db, request.device!.account, request.device!.deviceId),
  );
};
