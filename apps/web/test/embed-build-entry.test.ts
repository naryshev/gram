import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("embed build entry", () => {
  it("keeps both Vite plugins and the embed.html Rollup input", () => {
    const vite = readFileSync(join(webRoot, "vite.config.ts"), "utf8");
    expect(vite).toContain('embed: resolve(webRoot, "embed.html")');
    expect(vite).toContain("embed-html-no-crossorigin");
    expect(vite).toContain("gram-dev-local-csp");
  });

  it("fails the web build script when dist/embed.html is missing", () => {
    const pkg = JSON.parse(readFileSync(join(webRoot, "package.json"), "utf8")) as {
      scripts: { build: string };
    };
    expect(pkg.scripts.build).toContain("assert-embed-build.mjs");
    const script = readFileSync(join(webRoot, "scripts/assert-embed-build.mjs"), "utf8");
    expect(script).toContain("dist/embed.html");
  });
});
