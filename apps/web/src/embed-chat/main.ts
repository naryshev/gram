import { unverifiedContextLabel } from "@gram/protocol";
import { gramApiUrl } from "../lib/config.js";
import {
  createHostGuard,
  fetchEmbedOrigins,
  openEmbedPopup,
  parseEmbedChatQuery,
} from "./host-guard.js";

const PRODUCTION_API = "https://gram-api-production.up.railway.app";
const OPEN_LIMIT = 10;
const OPEN_WINDOW_MS = 60_000;
const REGISTRY_REFRESH_MS = 60_000;
const EMBED_PAIR_PATH = "/embed";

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
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((origin) => /^http:\/\/(127\.0\.0\.1|localhost):[1-9][0-9]{0,4}$/.test(origin));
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

async function boot(): Promise<void> {
  const dappId = parseEmbedChatQuery(window.location.search);
  if (!dappId) {
    console.info("APP_NOT_APPROVED");
    return;
  }
  const apiBase = gramApiUrl() ?? PRODUCTION_API;
  const origins = [...((await fetchEmbedOrigins(apiBase, dappId)) ?? []), ...localDevOrigins()].filter(
    (origin, index, all) => all.indexOf(origin) === index,
  );
  const guard = createHostGuard({ win: window, origins });
  if (guard.inert) return;

  const openAt: number[] = [];
  let openedPeer: string | null = null;

  window.setInterval(() => {
    void fetchEmbedOrigins(apiBase, dappId).then((next) => {
      const merged = next ? [...next, ...localDevOrigins()] : localDevOrigins();
      guard.refreshOrigins(merged.length > 0 ? merged : null);
    });
  }, REGISTRY_REFRESH_MS);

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
      installWalletStep();
    } else if (message.type === "open" && openedPeer && guard.consented) {
      guard.post({ gram: "embed", v: 1, type: "threadOpened", peer: openedPeer });
    }
  });
}

void boot();
