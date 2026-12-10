import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "**/.turbo/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "Library source stays isomorphic. Node built-ins belong in apps/api or packages/chain (node-only), not in shared src.",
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
