import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@gram/protocol/embed-messages": join(root, "../protocol/src/embed-messages.ts"),
    },
  },
  define: {
    __GRAM_DEV__: "true",
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.ts"],
  },
});
