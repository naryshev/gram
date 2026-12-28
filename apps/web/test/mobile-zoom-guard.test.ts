import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = readFileSync(join(rootDir, "index.html"), "utf8");
const appCss = readFileSync(join(rootDir, "src/styles/app.css"), "utf8");

describe("Mobile zoom guards", () => {
  it("locks the viewport scale and covers the safe area", () => {
    expect(indexHtml).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />',
    );
  });

  it("uses 16px form controls on mobile so iOS does not zoom on focus", () => {
    const guard = appCss.slice(appCss.indexOf("Mobile zoom guards"));
    const mobile = guard.slice(guard.indexOf("@media (max-width: 767px)"));
    expect(mobile).toMatch(
      /input,\s*textarea,\s*select,[^{]*\.composer-input[^{]*\{[^}]*font-size:\s*16px;/,
    );
  });

  it("disables double-tap zoom with touch-action: manipulation", () => {
    const guard = appCss.slice(appCss.indexOf("Mobile zoom guards"));
    expect(guard).toMatch(/html,\s*body\s*\{[^}]*touch-action:\s*manipulation;/);
    expect(appCss).toMatch(/touch-action:\s*pan-x pan-y;/);
  });

  it("lifts the mobile composer above the home indicator", () => {
    const guard = appCss.slice(appCss.indexOf("Mobile zoom guards"));
    expect(guard).toMatch(
      /\.pane \.composer,[^{]*\{[^}]*padding-bottom:\s*max\(\s*22px,\s*calc\(12px \+ env\(safe-area-inset-bottom,\s*0px\)\)\s*\);/,
    );
  });
});
