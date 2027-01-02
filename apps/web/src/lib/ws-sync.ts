import {
  WsServerEventSchema,
  type ApiClient,
  type WsServerEvent,
  type WsTypingClientMessage,
} from "@gram/api-client";

export interface TopicSync {
  start(topics: string[]): void;
  update(topics: string[]): void;
  stop(): void;
  send?(message: WsTypingClientMessage): boolean;
}

export interface WsNotifyEvent {
  type: "notify";
  box: "inbox" | "requests";
  dappId: string;
  notificationId: string;
}

export function createTopicSync(options: {
  client: ApiClient;
  onEvent: (event?: WsServerEvent) => void;
  onNotifyEvent?: (event: WsNotifyEvent) => void;
  onOpen?: () => void;
  WebSocketImpl?: typeof WebSocket;
}): TopicSync {
  const Socket = options.WebSocketImpl ?? (typeof WebSocket === "undefined" ? null : WebSocket);
  let socket: WebSocket | null = null;
  let topics: string[] = [];
  let stopped = true;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    const delay = Math.min(15_000, 500 * 2 ** attempt);
    attempt += 1;
    clearTimer();
    timer = setTimeout(() => {
      void connect();
    }, delay);
  }

  async function connect(): Promise<void> {
    if (stopped || !Socket) return;
    try {
      const ticket = await options.client.wsTicket();
      if (stopped) return;
      const url = options.client.wsUrl(ticket.ticket);
      socket?.close();
      const next = new Socket(url);
      socket = next;
      next.addEventListener("open", () => {
        if (stopped || socket !== next) return;
        attempt = 0;
        if (topics.length > 0) next.send(JSON.stringify({ sub: topics }));
        options.onOpen?.();
      });
      next.addEventListener("message", (event) => {
        try {
          const raw = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (
            raw &&
            raw.type === "notify" &&
            (raw.box === "inbox" || raw.box === "requests") &&
            typeof raw.dappId === "string" &&
            typeof raw.notificationId === "string"
          ) {
            options.onNotifyEvent?.({
              type: "notify",
              box: raw.box,
              dappId: raw.dappId,
              notificationId: raw.notificationId,
            });
            return;
          }
          const parsed = WsServerEventSchema.safeParse(raw);
          if (parsed.success) options.onEvent(parsed.data);
        } catch {
          // Ignore malformed fanout frames and keep the poll fallback.
        }
      });
      next.addEventListener("close", () => {
        if (socket !== next) return;
        socket = null;
        if (!stopped) scheduleReconnect();
      });
      next.addEventListener("error", () => {
        next.close();
      });
    } catch {
      if (!stopped) scheduleReconnect();
    }
  }

  return {
    start(nextTopics) {
      topics = [...new Set(nextTopics)];
      stopped = false;
      attempt = 0;
      void connect();
    },
    update(nextTopics) {
      topics = [...new Set(nextTopics)];
      if (socket && socket.readyState === Socket?.OPEN && topics.length > 0) {
        socket.send(JSON.stringify({ sub: topics }));
      }
    },
    send(message) {
      if (stopped || !socket || !Socket || socket.readyState !== Socket.OPEN) return false;
      socket.send(JSON.stringify(message));
      return true;
    },
    stop() {
      stopped = true;
      clearTimer();
      socket?.close();
      socket = null;
    },
  };
}
