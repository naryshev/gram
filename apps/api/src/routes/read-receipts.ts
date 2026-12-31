import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { ErrorBodySchema, ReadReceiptsSettingsSchema } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import { getReadReceiptsSettings, updateReadReceiptsSettings } from "../conversations/receipts.js";

export const readReceiptsRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.get(
    "/v1/me/settings/read-receipts",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: ReadReceiptsSettingsSchema } },
    },
    async (request) => {
      rateLimiter.hit(`read-receipts-settings:${request.device!.account}`, 60, 60_000);
      rateLimiter.hit(
        `read-receipts-settings-device:${request.device!.account}:${request.device!.deviceId}`,
        60,
        60_000,
      );
      return getReadReceiptsSettings(opts.db, request.device!.account);
    },
  );

  typed.patch(
    "/v1/me/settings/read-receipts",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 1024,
      schema: {
        body: ReadReceiptsSettingsSchema,
        response: { 200: ReadReceiptsSettingsSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`read-receipts-settings:${request.device!.account}`, 60, 60_000);
      rateLimiter.hit(
        `read-receipts-settings-device:${request.device!.account}:${request.device!.deviceId}`,
        60,
        60_000,
      );
      const saved = await updateReadReceiptsSettings(
        opts.db,
        opts.runtime,
        request.device!.account,
        request.body,
      );
      opts.runtime.hub.publishAccountEvent(request.device!.account, {
        type: "chat_state",
        scope: "settings",
      });
      return saved;
    },
  );
};
