import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "ts-mls-ratchet": new URL(
        "./node_modules/ts-mls/dist/src/ratchetTree.js",
        import.meta.url,
      ).pathname,
      "@noble/curves/nist.js": new URL(
        "../../node_modules/.pnpm/@noble+curves@2.2.0/node_modules/@noble/curves/nist.js",
        import.meta.url,
      ).pathname,
    },
  },
  define: {
    global: "globalThis",
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5173,
  },
});
