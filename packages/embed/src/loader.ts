import {
  EMBED_APP_ORIGIN,
  encodeHostMessage,
  isEmbedDappId,
  parseHostMessage,
  parseWidgetEvent,
  type EmbedContext,
  type EmbedTheme,
  type HostMessage,
  type WidgetEvent,
} from "./parser.js";

export class GramEmbedError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "GramEmbedError";
    this.code = code;
  }
}

export type GramEmbed = {
  open(a: { peer: string; context?: EmbedContext }): void;
  setTheme(t: EmbedTheme): void;
  close(): void;
  on<E extends WidgetEvent["type"]>(
    e: E,
    cb: (p: Extract<WidgetEvent, { type: E }>) => void,
  ): () => void;
  destroy(): void;
};

export type MountOptions = {
  app: string;
  theme?: EmbedTheme;
};

export type DevMountOptions = MountOptions & {
  gramOrigin?: string;
};

type Runtime = {
  origin: string;
  allowOverride: boolean;
};

const QUEUE_MAX = 8;
const OPEN_LIMIT = 10;
const OPEN_WINDOW_MS = 60_000;
const SANDBOX = "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";

let mounted = false;

function widgetSrc(origin: string, app: string): string {
  return `${origin}/embed/chat?app=${encodeURIComponent(app)}&v=1`;
}

export function isAllowedGramOrigin(value: string): boolean {
  if (!__GRAM_DEV__) return false;
  const local = /^http:\/\/(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}$/;
  const preview = /^https:\/\/[a-z0-9-]+\.vercel\.app$/;
  return value === EMBED_APP_ORIGIN || preview.test(value) || local.test(value);
}

function resolveOrigin(runtime: Runtime, override: string | undefined): string {
  if (!__GRAM_DEV__ || !runtime.allowOverride) return runtime.origin;
  const candidate =
    override ||
    (typeof globalThis !== "undefined"
      ? (globalThis as typeof globalThis & { GRAM_EMBED_ORIGIN?: string }).GRAM_EMBED_ORIGIN
      : undefined);
  if (candidate && isAllowedGramOrigin(candidate)) return candidate;
  return runtime.origin;
}

export function createMount(runtime: Runtime) {
  return function mount(
    el: HTMLElement,
    opts: DevMountOptions,
  ): GramEmbed {
    if (mounted) throw new GramEmbedError("ALREADY_MOUNTED");
    if (!el || typeof opts?.app !== "string" || !isEmbedDappId(opts.app)) {
      throw new GramEmbedError("BAD_APP");
    }
    const origin = resolveOrigin(runtime, __GRAM_DEV__ ? opts.gramOrigin : undefined);
    const iframe = document.createElement("iframe");
    iframe.src = widgetSrc(origin, opts.app);
    iframe.setAttribute("sandbox", SANDBOX);
    iframe.setAttribute("allow", "clipboard-write");
    iframe.setAttribute("referrerpolicy", "strict-origin");
    iframe.setAttribute("title", "Gram");
    el.appendChild(iframe);

    mounted = true;
    let destroyed = false;
    let ready = false;
    const queue: HostMessage[] = [];
    const listeners = new Map<WidgetEvent["type"], Set<(event: WidgetEvent) => void>>();
    const openAt: number[] = [];

    const post = (message: HostMessage) => {
      const target = iframe.contentWindow;
      if (!target || destroyed) return;
      target.postMessage(encodeHostMessage(message), origin);
    };

    const enqueue = (message: HostMessage) => {
      const next = queue.filter((item) => item.type !== message.type);
      next.push(message);
      while (next.length > QUEUE_MAX) next.shift();
      queue.length = 0;
      queue.push(...next);
    };

    const sendOrQueue = (message: HostMessage) => {
      if (destroyed) return;
      if (!ready) {
        enqueue(message);
        return;
      }
      post(message);
    };

    const emit = (event: WidgetEvent) => {
      const set = listeners.get(event.type);
      if (!set) return;
      for (const cb of set) cb(event);
    };

    const onMessage = (event: MessageEvent) => {
      if (destroyed) return;
      if (event.origin !== origin) return;
      if (event.source !== iframe.contentWindow) return;
      const parsed = parseWidgetEvent(event.data);
      if (!parsed) return;
      if (parsed.type === "ready" && !ready) {
        ready = true;
        const pending = queue.splice(0, queue.length);
        for (const item of pending) post(item);
      }
      emit(parsed);
    };

    window.addEventListener("message", onMessage);

    const theme = opts.theme ?? "auto";
    const boot = parseHostMessage({ gram: "embed", v: 1, type: "setTheme", theme });
    const sendBoot = () => {
      if (boot) post(boot);
    };
    iframe.addEventListener("load", sendBoot);
    if (iframe.contentDocument?.readyState === "complete") sendBoot();

    return {
      open(args) {
        const now = Date.now();
        while (openAt.length > 0 && now - openAt[0]! >= OPEN_WINDOW_MS) openAt.shift();
        if (openAt.length >= OPEN_LIMIT) {
          emit({ gram: "embed", v: 1, type: "error", code: "RATE_LIMITED" });
          return;
        }
        const message = parseHostMessage({
          gram: "embed",
          v: 1,
          type: "open",
          peer: args.peer,
          ...(args.context ? { context: args.context } : {}),
        });
        if (!message || message.type !== "open") {
          emit({ gram: "embed", v: 1, type: "error", code: "PEER_INVALID" });
          return;
        }
        openAt.push(now);
        sendOrQueue(message);
      },
      setTheme(next) {
        const message = parseHostMessage({ gram: "embed", v: 1, type: "setTheme", theme: next });
        if (message) sendOrQueue(message);
      },
      close() {
        sendOrQueue({ gram: "embed", v: 1, type: "close" });
      },
      on(type, cb) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb as (event: WidgetEvent) => void);
        return () => {
          set!.delete(cb as (event: WidgetEvent) => void);
        };
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        mounted = false;
        window.removeEventListener("message", onMessage);
        iframe.remove();
        listeners.clear();
        queue.length = 0;
      },
    };
  };
}

export const mount = createMount({ origin: EMBED_APP_ORIGIN, allowOverride: false });

export function resetEmbedMountForTests(): void {
  mounted = false;
}
