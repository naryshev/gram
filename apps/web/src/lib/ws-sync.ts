import {
  WsServerEventSchema,
  type ApiClient,
  type WsServerEvent,
  type WsTypingClientMessage,
} from "@gram/api-client";

/** Relay cap per WS subscribe frame (#138). */
export const MAX_WS_SUB_TOPICS = 200;

export interface TopicSync {
  start(topics: string[]): void;
  update(topics: string[]): void;
  stop(): void;
  send?(message: WsTypingClientMessage): boolean;
}

export function createTopicSync(options: {
  client: ApiClient;
  onEvent: (event?: WsServerEvent) => void;
  onOpen?: () => void;
  WebSocketImpl?: typeof WebSocket;
}): TopicSync {
  const Socket = options.WebSocketImpl ?? (typeof WebSocket === "undefined" ? null : WebSocket);
  let socket: WebSocket | null = null;
  let topics: string[] = [];
  let stopped = true;
  let attempt = 0;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cleanupLifecycle: (() => void) | null = null;

  function sendSubscriptions(target: WebSocket, list: readonly string[]): void {
    for (let i = 0; i < list.length; i += MAX_WS_SUB_TOPICS) {
      target.send(JSON.stringify({ sub: list.slice(i, i + MAX_WS_SUB_TOPICS) }));
    }
  }

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function detachSocket(): void {
    const prev = socket;
    socket = null;
    if (prev) {
      try {
        prev.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
  }

  function scheduleReconnect(gen: number): void {
    if (stopped || gen !== generation) return;
    const delay = Math.min(15_000, 500 * 2 ** attempt);
    attempt += 1;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void connect(gen);
    }, delay);
  }

  async function connect(gen: number): Promise<void> {
    if (stopped || !Socket || gen !== generation) return;
    try {
      const ticket = await options.client.wsTicket();
      if (stopped || gen !== generation) return;
      const url = options.client.wsUrl(ticket.ticket);
      detachSocket();
      const next = new Socket(url);
      socket = next;
      next.addEventListener("open", () => {
        if (stopped || socket !== next || gen !== generation) return;
        attempt = 0;
        if (topics.length > 0) sendSubscriptions(next, topics);
        options.onOpen?.();
      });
      next.addEventListener("message", (event) => {
        if (stopped || socket !== next || gen !== generation) return;
        try {
          const parsed = WsServerEventSchema.safeParse(JSON.parse(String(event.data)));
          if (parsed.success) options.onEvent(parsed.data);
        } catch {
          // Ignore malformed fanout frames and keep the poll fallback.
        }
      });
      next.addEventListener("close", () => {
        if (socket !== next) return;
        socket = null;
        if (!stopped && gen === generation) scheduleReconnect(gen);
      });
      next.addEventListener("error", () => {
        if (socket !== next) return;
        next.close();
      });
    } catch {
      if (!stopped && gen === generation) scheduleReconnect(gen);
    }
  }

  function reconnectIfDisconnected(): void {
    if (stopped || !Socket) return;
    if (socket && (socket.readyState === Socket.OPEN || socket.readyState === Socket.CONNECTING)) {
      return;
    }
    clearTimer();
    attempt = 0;
    generation += 1;
    void connect(generation);
  }

  function attachLifecycle(): void {
    if (cleanupLifecycle) return;
    const win = typeof window !== "undefined" ? window : null;
    const doc = typeof document !== "undefined" ? document : null;
    const onOnline = () => reconnectIfDisconnected();
    const onVisibility = () => {
      if (doc && doc.visibilityState === "visible") reconnectIfDisconnected();
    };
    win?.addEventListener("online", onOnline);
    doc?.addEventListener("visibilitychange", onVisibility);
    cleanupLifecycle = () => {
      win?.removeEventListener("online", onOnline);
      doc?.removeEventListener("visibilitychange", onVisibility);
      cleanupLifecycle = null;
    };
  }

  return {
    start(nextTopics) {
      topics = [...new Set(nextTopics)];
      stopped = false;
      attempt = 0;
      clearTimer();
      detachSocket();
      generation += 1;
      attachLifecycle();
      void connect(generation);
    },
    update(nextTopics) {
      topics = [...new Set(nextTopics)];
      if (socket && socket.readyState === Socket?.OPEN && topics.length > 0) {
        sendSubscriptions(socket, topics);
      }
    },
    send(message) {
      if (stopped || !socket || !Socket || socket.readyState !== Socket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    stop() {
      stopped = true;
      generation += 1;
      clearTimer();
      cleanupLifecycle?.();
      detachSocket();
    },
  };
}
