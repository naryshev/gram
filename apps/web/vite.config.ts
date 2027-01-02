import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import {
  DEFAULT_EMBED_ORIGINS_API,
  embedChatCsp,
  messagingAppsEnabled,
  parseDevOrigins,
  resolveEmbedFrameAncestors,
} from "../embed-chat-csp.js";

const EMBED_CHAT_BASE_CSP =
  "default-src 'self'; script-src 'self'; connect-src 'self' http://127.0.0.1:* http://localhost:*";

const require = createRequire(import.meta.url);
const webRoot = fileURLToPath(new URL(".", import.meta.url));

function packageRoot(name: string, paths: string[] = [webRoot]): string {
  let dir = dirname(require.resolve(name, { paths }));
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = require(join(dir, "package.json")) as { name?: string };
      if (pkg.name === name) return dir;
    } catch {
      // Keep walking toward the package root.
    }
    dir = dirname(dir);
  }
  throw new Error(`Could not resolve the installed ${name} package`);
}

function nobleCurvesDir(): string {
  return packageRoot("@noble/curves", [webRoot]);
}

function manualChunks(id: string): string | undefined {
  if (!id.includes("node_modules") && !id.includes("/packages/crypto/")) {
    return undefined;
  }
  if (
    id.includes("/node_modules/react/") ||
    id.includes("/node_modules/react-dom/") ||
    id.includes("/node_modules/react-router/") ||
    id.includes("/node_modules/zustand/") ||
    id.includes("/node_modules/@tanstack/")
  ) {
    return "react-vendor";
  }
  if (
    id.includes("/node_modules/@reown/") ||
    id.includes("/node_modules/@walletconnect/") ||
    id.includes("/node_modules/@hashgraph/hedera-wallet-connect/") ||
    id.includes("/node_modules/ethers/")
  ) {
    return "walletconnect";
  }
  if (id.includes("/node_modules/@hiero-ledger/")) {
    return "hedera-sdk";
  }
  if (
    id.includes("/node_modules/@noble/") ||
    id.includes("/node_modules/ts-mls/") ||
    id.includes("/packages/crypto/")
  ) {
    return "crypto";
  }
  return undefined;
}

export default defineConfig({
  envPrefix: ["VITE_", "GRAM_EMBED_"],
  resolve: {
    alias: {
      "@noble/curves/ed25519.js": join(nobleCurvesDir(), "ed25519.js"),
      "@noble/curves/ed448.js": join(nobleCurvesDir(), "ed448.js"),
      "@noble/curves/nist.js": join(nobleCurvesDir(), "nist.js"),
      "ts-mls-ratchet": join(packageRoot("ts-mls"), "dist/src/ratchetTree.js"),
    },
  },
  define: {
    global: "globalThis",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: "hidden",
    rollupOptions: {
      input: {
        main: resolve(webRoot, "index.html"),
        embed: resolve(webRoot, "embed.html"),
        embedChat: resolve(webRoot, "embed-chat.html"),
      },
      output: {
        manualChunks,
      },
    },
  },
  server: {
    port: 5173,
  },
  plugins: [
    react(),
    {
      name: "embed-html-no-crossorigin",
      transformIndexHtml(html, ctx) {
        if (!ctx.filename.endsWith("embed.html") && !ctx.filename.endsWith("embed-chat.html")) return html;
        // Module scripts are CORS requests. A sandboxed HashPack frame can give
        // this document an opaque origin, and Vite's default crossorigin
        // attribute would then require ACAO on every asset.
        return html.replace(/\s+crossorigin(?:="[^"]*")?/g, "");
      },
    },
    {
      name: "embed-chat-local",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = req.url ?? "";
          if (url === "/embed/loader.js" || url === "/embed.js") {
            res.setHeader("Content-Type", "text/javascript; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            try {
              res.end(readFileSync(resolve(webRoot, "../../packages/embed/dist/embed.iife.js")));
            } catch {
              res.statusCode = 404;
              res.end("loader missing");
            }
            return;
          }
          if (url.startsWith("/embed/chat")) {
            const requestUrl = new URL(url, "http://127.0.0.1");
            void resolveEmbedFrameAncestors({
              url: requestUrl,
              enabled: messagingAppsEnabled(process.env.MESSAGING_APPS_ENABLED),
              apiBase:
                process.env.GRAM_EMBED_ORIGINS_API ??
                process.env.VITE_GRAM_API_URL ??
                DEFAULT_EMBED_ORIGINS_API,
              devOrigins: parseDevOrigins(process.env.GRAM_EMBED_DEV_ORIGINS, {
                NODE_ENV: "development",
              }),
            }).then((frameAncestors) => {
              const setHeader = res.setHeader.bind(res);
              res.setHeader = ((name: string, value: number | string | readonly string[]) => {
                if (name.toLowerCase() === "cache-control") return setHeader("Cache-Control", "no-store");
                return setHeader(name, value);
              }) as typeof res.setHeader;
              res.setHeader("Cache-Control", "no-store");
              res.setHeader(
                "Content-Security-Policy",
                embedChatCsp(EMBED_CHAT_BASE_CSP, frameAncestors),
              );
              if (frameAncestors === "frame-ancestors 'none'") {
                res.setHeader("X-Frame-Options", "DENY");
              }
              req.url = "/embed-chat.html" + (url.includes("?") ? url.slice(url.indexOf("?")) : "");
              next();
            }, next);
            return;
          }
          next();
        });
      },
    },
    {
      name: "gram-dev-local-csp",
      transformIndexHtml(html, ctx) {
        // Production index.html CSP stays unchanged. Vite serve needs loopback
        // API/WS so local verification can talk to apps/api without HashPack.
        if (!ctx.server) return html;
        return html
          .replace(
            "connect-src 'self'",
            "connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*",
          )
          .replace(
            "style-src 'self' https://fonts.googleapis.com",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
          );
      },
    },
  ],
});
