import { unverifiedContextLabel } from "@gram/protocol";
import { gramApiUrl } from "../lib/config.js";
import { createHostGuard, fetchEmbedOrigins, parseEmbedChatQuery } from "./host-guard.js";

const PRODUCTION_API = "https://gram-api-production.up.railway.app";
const OPEN_LIMIT = 10;
const OPEN_WINDOW_MS = 60_000;

function renderContext(dappId: string, title: string): void {
  let node = document.getElementById("embed-context");
  if (!node) {
    node = document.createElement("p");
    node.id = "embed-context";
    document.body.appendChild(node);
  }
  node.textContent = unverifiedContextLabel(dappId, title);
}

async function boot(): Promise<void> {
  const dappId = parseEmbedChatQuery(window.location.search);
  if (!dappId) {
    console.info("APP_NOT_APPROVED");
    return;
  }
  const apiBase = gramApiUrl() ?? PRODUCTION_API;
  const origins = await fetchEmbedOrigins(apiBase, dappId);
  const guard = createHostGuard({ win: window, origins: origins ?? [] });
  if (guard.inert) return;

  const openAt: number[] = [];
  let openedPeer: string | null = null;

  window.addEventListener("message", (event) => {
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
    if (!document.documentElement.dataset.ready) {
      document.documentElement.dataset.ready = "1";
      guard.post({ gram: "embed", v: 1, type: "ready" });
      guard.post({ gram: "embed", v: 1, type: "consentRequired" });
      guard.post({ gram: "embed", v: 1, type: "resize", h: 480 });
    } else if (message.type === "open" && openedPeer && guard.consented) {
      guard.post({ gram: "embed", v: 1, type: "threadOpened", peer: openedPeer });
    }
  });
}

void boot();
