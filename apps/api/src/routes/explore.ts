import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ErrorBodySchema,
  ExploreServersQuerySchema,
  ExploreServersResponseSchema,
  ExploreWalletLookupParamsSchema,
  ExploreWalletLookupResponseSchema,
  ExploreWalletsQuerySchema,
  ExploreWalletsResponseSchema,
} from "@gram/api-client";
import type { ApiConfig } from "../config.js";
import type { Database } from "../db/client.js";
import type { MirrorFetcher } from "../explore/mirror.js";
import { listExploreServers, listExploreWallets, lookupExploreWallet } from "../explore/service.js";
import { rateLimiter } from "../rate-limit.js";

function hitExploreLimit(request: FastifyRequest, bucket: string, limit: number): void {
  rateLimiter.hit(`${bucket}:ip:${request.ip}`, limit, 60_000);
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.length > 0) {
    const deviceKey = createHash("sha256").update(authorization).digest("hex");
    rateLimiter.hit(`${bucket}:device:${deviceKey}`, limit, 60_000);
  }
}

export const exploreRoutes: FastifyPluginAsync<{
  db: Database;
  config: ApiConfig;
  mirror: MirrorFetcher;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/v1/explore/wallets",
    {
      schema: {
        querystring: ExploreWalletsQuerySchema,
        response: { 200: ExploreWalletsResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      hitExploreLimit(request, "explore-wallets", 60);
      return listExploreWallets(opts.db, request.query);
    },
  );

  typed.get(
    "/v1/explore/wallets/:accountOrHandle",
    {
      schema: {
        params: ExploreWalletLookupParamsSchema,
        response: {
          200: ExploreWalletLookupResponseSchema,
          400: ErrorBodySchema,
          404: ErrorBodySchema,
        },
      },
    },
    async (request) => {
      hitExploreLimit(request, "explore-lookup", 20);
      return lookupExploreWallet(
        opts.db,
        opts.mirror,
        request.params.accountOrHandle,
        opts.config.exploreCacheTtlMs,
      );
    },
  );

  typed.get(
    "/v1/explore/servers",
    {
      schema: {
        querystring: ExploreServersQuerySchema,
        response: { 200: ExploreServersResponseSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      hitExploreLimit(request, "explore-servers", 60);
      return listExploreServers(opts.db, request.query);
    },
  );
};
