import type { FastifyPluginAsync } from "fastify";
import { WsSubscribeMessageSchema } from "@gram/api-client";
import { ErrorCode } from "@gram/api-client";
import type { Database } from "../db/client.js";
import type { ApiRuntime } from "../runtime.js";
import { verifyAccessToken } from "../auth/jwt.js";
import { requireActiveDevice } from "../auth/service.js";
import { HttpError } from "../errors.js";

export const wsRoutes: FastifyPluginAsync<{
  db: Database;
  jwtSecret: string;
  runtime: ApiRuntime;
}> = async (app, opts) => {
  app.get("/v1/ws", { websocket: true }, (socket, request) => {
    const pending: string[] = [];
    let client: ReturnType<ApiRuntime["hub"]["add"]> | null = null;

    const handle = (raw: string) => {
      if (!client) {
        pending.push(raw);
        return;
      }
      try {
        const parsed = WsSubscribeMessageSchema.parse(JSON.parse(raw));
        opts.runtime.hub.subscribe(client, parsed.sub);
        socket.send(JSON.stringify({ type: "sub", topics: parsed.sub }));
      } catch {
        socket.send(JSON.stringify({ error: { code: "INVALID_REQUEST", message: "invalid subscribe" } }));
      }
    };

    socket.on("message", (raw) => {
      handle(String(raw));
    });

    void (async () => {
      try {
        const query = request.query as { ticket?: string };
        const header = request.headers.authorization;
        const bearer = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
        const ticket = query.ticket ?? bearer;
        if (!ticket) throw new HttpError(401, ErrorCode.UNAUTHORIZED, "missing websocket ticket");
        const claims = await verifyAccessToken(opts.jwtSecret, ticket);
        await requireActiveDevice(opts.db, claims.account, claims.devicePk);
        client = opts.runtime.hub.add(socket, claims.account, claims.deviceId);
        for (const raw of pending) handle(raw);
        pending.length = 0;
      } catch {
        socket.close(4401, "unauthorized");
      }
    })();
  });
};
