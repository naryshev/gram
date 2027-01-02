import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "**/.turbo/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["apps/web/**/*.{ts,tsx}", "packages/embed/**/*.{ts,js,mjs}"],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        localStorage: "readonly",
        sessionStorage: "readonly",
        fetch: "readonly",
        Response: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        Request: "readonly",
        Headers: "readonly",
        WebSocket: "readonly",
        XMLHttpRequest: "readonly",
        btoa: "readonly",
        atob: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: [
      "packages/protocol/src/**/*.ts",
      "packages/crypto/src/**/*.ts",
      "packages/ledger/src/**/*.ts",
      "packages/core/src/**/*.ts",
      "packages/api-client/src/**/*.ts",
      "packages/embed/src/**/*.ts",
      "apps/web/src/**/*.ts",
      "apps/web/src/**/*.tsx",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "This package runs in the browser. Node built-ins belong in apps/api or packages/chain.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/protocol/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@gram/*"],
              message:
                "@gram/protocol is the dependency leaf (§11.2). It must not import other @gram packages.",
            },
            {
              group: ["node:*"],
              message: "@gram/protocol must stay isomorphic (browser and Node).",
            },
          ],
        },
      ],
    },
  },
);
