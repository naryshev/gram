import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import {
  ChatStateResponseSchema,
  ChatThreadParamsSchema,
  ChatThreadStatePatchSchema,
  ChatThreadStateSchema,
  ClientSettingsPatchSchema,
  ClientSettingsSchema,
  ErrorBodySchema,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { rateLimiter } from "../rate-limit.js";
import { getChatState, updateChatThreadState, updateClientSettings } from "../chat-state/service.js";

const CHAT_STATE_WINDOW_MS = 60_000;
// Every write notifies all of the account's devices, and each one re-reads the snapshot.
const CHAT_STATE_LIMITS = {
  read: { device: 120, account: 360 },
  write: { device: 240, account: 480 },
} as const;

function limitChatState(device: { account: string; deviceId: string }, kind: "read" | "write"): string {
  const limits = CHAT_STATE_LIMITS[kind];
  // Check the device first so a device that is already blocked doesn't consume the account ceiling.
  rateLimiter.hit(
    "chat-state-" + kind + "-device:" + JSON.stringify([device.account, device.deviceId]),
    limits.device,
    CHAT_STATE_WINDOW_MS,
  );
  rateLimiter.hit("chat-state-" + kind + ":" + device.account, limits.account, CHAT_STATE_WINDOW_MS);
  return device.account;
}

/** Per-account chat-list state. Every route uses the caller's own account from the access token. */
export const chatStateRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.get(
    "/v1/me/chat-state",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: ChatStateResponseSchema, 401: ErrorBodySchema } },
    },
    async (request) => {
      const account = limitChatState(request.device!, "read");
      return getChatState(opts.db, account);
    },
  );

  typed.patch(
    "/v1/me/chat-state/threads/:threadKey",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 1024,
      schema: {
        params: ChatThreadParamsSchema,
        body: ChatThreadStatePatchSchema,
        response: { 200: ChatThreadStateSchema, 400: ErrorBodySchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      const account = limitChatState(request.device!, "write");
      const saved = await updateChatThreadState(opts.db, account, request.params.threadKey, request.body);
      opts.runtime.hub.publishAccountEvent(account, { type: "chat_state", scope: "threads" });
      return saved;
    },
  );

  typed.patch(
    "/v1/me/settings",
    {
      preHandler: guards.requireAccess,
      bodyLimit: 1024,
      schema: {
        body: ClientSettingsPatchSchema,
        response: { 200: ClientSettingsSchema, 400: ErrorBodySchema, 401: ErrorBodySchema },
      },
    },
    async (request) => {
      const account = limitChatState(request.device!, "write");
      const saved = await updateClientSettings(opts.db, account, request.body);
      opts.runtime.hub.publishAccountEvent(account, { type: "chat_state", scope: "settings" });
      return saved;
    },
  );
};
