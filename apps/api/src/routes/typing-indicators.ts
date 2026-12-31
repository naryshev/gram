import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { ErrorBodySchema, TypingIndicatorsSettingsSchema } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import { getTypingIndicatorsSettings, typingService } from "../ws/typing.js";

export const typingIndicatorsRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.get(
    "/v1/me/settings/typing-indicators",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: TypingIndicatorsSettingsSchema } },
    },
    async (request) => {
      rateLimiter.hit(`typing-indicators-settings:${request.device!.account}`, 60, 60_000);
      rateLimiter.hit(
        `typing-indicators-settings-device:${request.device!.account}:${request.device!.deviceId}`,
        60,
        60_000,
      );
      return getTypingIndicatorsSettings(opts.db, request.device!.account);
    },
  );

  typed.patch(
    "/v1/me/settings/typing-indicators",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 1024,
      schema: {
        body: TypingIndicatorsSettingsSchema,
        response: { 200: TypingIndicatorsSettingsSchema, 400: ErrorBodySchema },
      },
    },
    async (request) => {
      rateLimiter.hit(`typing-indicators-settings:${request.device!.account}`, 60, 60_000);
      rateLimiter.hit(
        `typing-indicators-settings-device:${request.device!.account}:${request.device!.deviceId}`,
        60,
        60_000,
      );
      const saved = await typingService(opts.db, opts.runtime).update(request.device!.account, request.body);
      opts.runtime.hub.publishAccountEvent(request.device!.account, {
        type: "chat_state",
        scope: "settings",
      });
      return saved;
    },
  );
};
