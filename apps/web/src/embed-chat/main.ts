import { unverifiedContextLabel } from "@gram/protocol";
import { parseDevOrigins } from "../../../embed-chat-csp.js";
import { gramApiUrl } from "../lib/config.js";
import {
  EMBED_PRE_PIN_BUFFER_MAX,
  createHostGuard,
  fetchEmbedOriginsDetailed,
  openEmbedPopup,
  originsFromRegistry,
  parseEmbedChatQuery,
  type HostGuard,
} from "./host-guard.js";

const PRODUCTION_API = "https://gram-api-production.up.railway.app";
const OPEN_LIMIT = 10;
const OPEN_WINDOW_MS = 60_000;
const REGISTRY_REFRESH_MS = 60_000;
const EMBED_PAIR_PATH = "/embed";

export type EmbedChatBoot = {
  apiBase?: string;
  fetchImpl?: typeof fetch;
  refreshMs?: number;
};

function renderContext(dappId: string, title: string): void {
  let node = document.getElementById("embed-context");
  if (!node) {
    node = document.createElement("p");
    node.id = "embed-context";
    document.body.appendChild(node);
  }
  node.textContent = unverifiedContextLabel(dappId, title);
}

function localDevOrigins(): string[] {
  if (!import.meta.env.DEV) return [];
  const raw = import.meta.env.VITE_GRAM_EMBED_DEV_ORIGINS ?? import.meta.env.GRAM_EMBED_DEV_ORIGINS;
  return parseDevOrigins(typeof raw === "string" ? raw : undefined, { NODE_ENV: "development" });
}

function installWalletStep(): void {
  if (document.getElementById("embed-wallet")) return;
  const button = document.createElement("button");
  button.id = "embed-wallet";
  button.type = "button";
  button.textContent = "Connect wallet";
  button.addEventListener("click", () => {
    openEmbedPopup(`${window.location.origin}${EMBED_PAIR_PATH}`);
  });
  document.body.appendChild(button);
}

export async function startEmbedChat(options: EmbedChatBoot = {}): Promise<HostGuard | null> {
  const pending: MessageEvent[] = [];
  let guard: HostGuard | null = null;
  let refreshSeq = 0;
  const openAt: number[] = [];
  let openedPeer: string | null = null;
  let dappId: string | null = null;

  const deliver = (event: MessageEvent) => {
    if (!guard || !dappId) return;
    const message = guard.handle(event);
    if (!message || guard.inert || !guard.hostOrigin) return;
    if (message.type === "setTheme") {
      document.documentElement.dataset.theme = message.theme;
    } else if (message.type === "close") {
      document.documentElement.dataset.closed = "1";
    } else if (message.type === "open") {
      const now = Date.now();
      while (openAt.length > 0 && now - openAt[0]! >= OPEN_WINDOW_MS) openAt.shift();
      if (openAt.length >= OPEN_LIMIT) {
        guard.post({ gram: "embed", v: 1, type: "error", code: "RATE_LIMITED" });
        return;
      }
      openAt.push(now);
      openedPeer = message.peer;
      if (message.context) renderContext(dappId, message.context.title);
    }
    if (message.type === "open" && openedPeer && guard.consented) {
      guard.post({ gram: "embed", v: 1, type: "threadOpened", peer: openedPeer });
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (!guard) {
      if (event.source !== window.parent) return;
      if (pending.length < EMBED_PRE_PIN_BUFFER_MAX) pending.push(event);
      return;
    }
    deliver(event);
  };
  window.addEventListener("message", onMessage);

  dappId = parseEmbedChatQuery(window.location.search);
  if (!dappId) {
    pending.length = 0;
    console.info("APP_NOT_APPROVED");
    return null;
  }

  const apiBase = options.apiBase ?? gramApiUrl() ?? PRODUCTION_API;
  const fetchImpl = options.fetchImpl ?? fetch;
  const registry = await fetchEmbedOriginsDetailed(apiBase, dappId, fetchImpl);
  const origins = originsFromRegistry(registry, localDevOrigins());
  pending.length = 0;

  guard = createHostGuard({
    win: window,
    origins,
    onInert: () => {
      pending.length = 0;
      refreshSeq += 1;
      window.removeEventListener("message", onMessage);
    },
  });
  if (guard.inert || !guard.pinHost()) {
    pending.length = 0;
    return guard;
  }

  guard.post({ gram: "embed", v: 1, type: "ready" });
  guard.post({ gram: "embed", v: 1, type: "consentRequired" });
  guard.post({ gram: "embed", v: 1, type: "resize", h: 480 });
  installWalletStep();
  document.documentElement.dataset.ready = "1";

  const refreshMs = options.refreshMs ?? REGISTRY_REFRESH_MS;
  if (refreshMs > 0) {
    window.setInterval(() => {
      const seq = ++refreshSeq;
      void fetchEmbedOriginsDetailed(apiBase, dappId, fetchImpl).then((next) => {
        if (seq !== refreshSeq || !guard || guard.inert) return;
        const merged = originsFromRegistry(next, localDevOrigins());
        guard.refreshOrigins(merged.length > 0 ? merged : null);
      });
    }, refreshMs);
  }

  return guard;
}

if (!import.meta.env.VITEST) void startEmbedChat();
