import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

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

const codeSplitting = {
  groups: [
    {
      // Keep the bundler preload helper out of the MLS/keystore chunk so /embed
      // does not download crypto code just to load its own modules.
      name: "preload-helper",
      test: /preload-helper/,
      priority: 3,
      minSize: 0,
    },
    {
      name: "react-vendor",
      test: /node_modules[\\/](react|react-dom|react-router|zustand|@tanstack)[\\/]/,
      priority: 2,
    },
    {
      name: "walletconnect",
      test: /node_modules[\\/](@reown|@walletconnect|@hashgraph[\\/]hedera-wallet-connect|ethers)[\\/]/,
      priority: 2,
    },
    {
      name: "hedera-sdk",
      test: /node_modules[\\/]@hiero-ledger[\\/]/,
      priority: 3,
    },
    {
      name: "crypto",
      test: /node_modules[\\/](@noble|ts-mls)[\\/]|[\\/]packages[\\/]crypto[\\/]/,
      priority: 1,
    },
  ],
};

export default defineConfig({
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
      },
      output: {
        codeSplitting,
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
        if (!ctx.filename.endsWith("embed.html")) return html;
        // Module scripts are CORS requests. A sandboxed HashPack frame can give
        // this document an opaque origin, and Vite's default crossorigin
        // attribute would then require ACAO on every asset.
        return html.replace(/\s+crossorigin(?:="[^"]*")?/g, "");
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
