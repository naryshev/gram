import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { WsSubscribeMessageSchema, WsTicketResponseSchema } from "@gram/api-client";
import type { WebSocket } from "ws";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { createAuthGuards } from "../auth/middleware.js";
import { consumeWsTicket, issueWsTicket } from "../auth/tickets.js";
import { HttpError } from "../errors.js";
import { rateLimiter } from "../rate-limit.js";
import { authorizeTopicsBatch } from "../relay/service.js";
import { getReadReceiptsSettings } from "../conversations/receipts.js";
import { typingService } from "../ws/typing.js";

export const MAX_PENDING_WS_FRAMES = 8;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

export const wsRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guards = createAuthGuards(opts.db, opts.jwtSecret);
  const aliveSockets = new Map<WebSocket, boolean>();

  const heartbeat = setInterval(() => {
    for (const [socket, alive] of aliveSockets.entries()) {
      if (socket.readyState !== 1) {
        aliveSockets.delete(socket);
        continue;
      }
      if (!alive) {
        aliveSockets.delete(socket);
        socket.terminate();
        continue;
      }
      aliveSockets.set(socket, false);
      socket.ping();
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  app.addHook("onClose", async () => {
    clearInterval(heartbeat);
    aliveSockets.clear();
  });

  typed.post(
    "/v1/ws/ticket",
    {
      preHandler: guards.requireAccess,
      schema: { response: { 200: WsTicketResponseSchema } },
    },
    async (request) => {
      rateLimiter.hit(`ws-ticket:${request.device!.account}`, 30, 60_000);
      rateLimiter.hit(`ws-ticket-ip:${request.ip}`, 60, 60_000);
      return issueWsTicket(opts.db, request.device!);
    },
  );

  app.get("/v1/ws", { websocket: true }, (socket, request) => {
    // Disable Nagle's algorithm so small realtime frames flush immediately.
    const rawSocket = (socket as unknown as { _socket?: { setNoDelay?: (noDelay: boolean) => void } })
      ._socket;
    rawSocket?.setNoDelay?.(true);

    aliveSockets.set(socket, true);
    socket.on("pong", () => {
      aliveSockets.set(socket, true);
    });

    const pending: string[] = [];
    let client: ReturnType<ApiRuntime["hub"]["add"]> | null = null;
    let closed = false;

    const handle = (raw: string) => {
      if (closed) return;
      if (!client) {
        if (pending.length >= MAX_PENDING_WS_FRAMES) {
          closed = true;
          pending.length = 0;
          socket.close(4429, "too many pre-auth messages");
          return;
        }
        pending.push(raw);
        return;
      }
      try {
        const data: unknown = JSON.parse(raw);
        if (
          data !== null &&
          typeof data === "object" &&
          (data as { type?: unknown }).type === "typing"
        ) {
          typingService(opts.db, opts.runtime).handle(opts.runtime, client, data);
          return;
        }
      } catch {
        // Let the existing subscription handler reject malformed frames.
      }
      void (async () => {
        try {
          const parsed = WsSubscribeMessageSchema.parse(JSON.parse(raw));
          const hub = opts.runtime.hub;
          const revision = hub.revocationVersion;
          await authorizeTopicsBatch(opts.db, opts.runtime, parsed.sub, client!.account);
          hub.subscribe(client!, parsed.sub);
          // A removal between authorization and subscription must not leave the socket subscribed.
          if (hub.revocationVersion !== revision) {
            try {
              await authorizeTopicsBatch(opts.db, opts.runtime, parsed.sub, client!.account);
            } catch (err) {
              for (const topicId of parsed.sub) {
                try {
                  await authorizeTopicsBatch(opts.db, opts.runtime, [topicId], client!.account);
                } catch {
                  hub.removeClientSubscription(client!, topicId);
                }
              }
              throw err;
            }
          }
          socket.send(JSON.stringify({ type: "sub", topics: parsed.sub }));
        } catch (err) {
          if (err instanceof HttpError && err.code === "RATE_LIMITED") {
            socket.send(JSON.stringify({ error: { code: "RATE_LIMITED", message: err.message } }));
            return;
          }
          socket.send(
            JSON.stringify({ error: { code: "FORBIDDEN", message: "unauthorized topic" } }),
          );
        }
      })();
    };

    socket.on("message", (raw) => {
      handle(String(raw));
    });

    socket.on("close", () => {
      closed = true;
      pending.length = 0;
      aliveSockets.delete(socket);
    });

    void (async () => {
      try {
        const query = request.query as { ticket?: string };
        if (!query.ticket) throw new Error("missing ticket");
        const claims = await consumeWsTicket(opts.db, query.ticket);
        if (closed) return;
        client = opts.runtime.hub.add(socket, claims.account, claims.deviceId);
        // Load privacy before processing subscriptions, retrying if a toggle raced the read.
        for (;;) {
          const version = opts.runtime.hub.privacyVersion;
          const settings = await getReadReceiptsSettings(opts.db, claims.account);
          if (version === opts.runtime.hub.privacyVersion) {
            client.readReceipts = settings.readReceipts;
            break;
          }
          if (closed) return;
        }
        if (closed) return;
        for (const raw of pending) handle(raw);
        pending.length = 0;
      } catch (err) {
        closed = true;
        aliveSockets.delete(socket);
        if (err instanceof HttpError && err.status === 429) {
          socket.close(4429, "too many connections");
          return;
        }
        socket.close(4401, "unauthorized");
      }
    })();
  });
};
