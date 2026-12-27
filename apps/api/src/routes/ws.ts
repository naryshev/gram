import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { WsSubscribeMessageSchema, WsTicketResponseSchema } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { consumeWsTicket, issueWsTicket } from "../auth/tickets.js";
import { authorizeTopicAccess } from "../relay/service.js";

export const wsRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);

  typed.post(
    "/v1/ws/ticket",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: WsTicketResponseSchema } },
    },
    async (request) => issueWsTicket(opts.db, request.device!),
  );

  app.get("/v1/ws", { websocket: true }, (socket, request) => {
    const pending: string[] = [];
    let client: ReturnType<ApiRuntime["hub"]["add"]> | null = null;

    const handle = (raw: string) => {
      if (!client) {
        pending.push(raw);
        return;
      }
      void (async () => {
        try {
          const parsed = WsSubscribeMessageSchema.parse(JSON.parse(raw));
          for (const topicId of parsed.sub) {
            await authorizeTopicAccess(opts.db, opts.runtime, topicId, client!.account);
          }
          opts.runtime.hub.subscribe(client!, parsed.sub);
          socket.send(JSON.stringify({ type: "sub", topics: parsed.sub }));
        } catch {
          socket.send(JSON.stringify({ error: { code: "FORBIDDEN", message: "unauthorized topic" } }));
        }
      })();
    };

    socket.on("message", (raw) => {
      handle(String(raw));
    });

    void (async () => {
      try {
        const query = request.query as { ticket?: string };
        if (!query.ticket) throw new Error("missing ticket");
        const claims = await consumeWsTicket(opts.db, query.ticket);
        client = opts.runtime.hub.add(socket, claims.account, claims.deviceId);
        for (const raw of pending) handle(raw);
        pending.length = 0;
      } catch {
        socket.close(4401, "unauthorized");
      }
    })();
  });
};
