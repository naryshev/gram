import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const apps = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const modalUi = readFileSync(
  require.resolve("@walletconnect/modal-ui/dist/index.js", {
    paths: [resolve(apps, "web")],
  }),
  "utf8",
);

function directive(csp: string, name: string): string | undefined {
  return csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(name + " "));
}

describe("WalletConnect modal CSP", () => {
  it("records the inline styles wcm-modal needs", () => {
    expect(modalUi).toContain('style="${`width: ${this.size}px`}"');
    expect(modalUi).toContain("root.style.setProperty");
    expect(modalUi).toContain("WcmQrCode.styles");
  });

  it("allows those styles without unsafe-inline on style-src or any script-src change", () => {
    const config = JSON.parse(readFileSync(join(apps, "vercel.json"), "utf8")) as {
      headers: Array<{
        has?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    const appRules = config.headers.filter((rule) =>
      rule.has?.some((item) => item.value === "app.usegram.app" || item.value === "www.app.usegram.app"),
    );
    expect(appRules.length).toBeGreaterThan(0);
    for (const rule of appRules) {
      const csp = rule.headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
      if (!csp.includes("style-src ")) continue;
      expect(directive(csp, "script-src")).toBe("script-src 'self'");
      expect(directive(csp, "style-src")).toBe("style-src 'self' https://fonts.googleapis.com");
      expect(directive(csp, "style-src")).not.toContain("unsafe-inline");
      expect(directive(csp, "style-src-elem")).toBe(
        "style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com",
      );
      expect(directive(csp, "style-src-attr")).toBe("style-src-attr 'unsafe-inline'");
    }

    const html = readFileSync(join(apps, "web/index.html"), "utf8");
    expect(html).toContain("style-src-attr 'unsafe-inline'");
    expect(html).toContain("style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com");
    const meta = /content="([^"]*script-src[^"]*)"/.exec(html)?.[1] ?? "";
    expect(directive(meta, "script-src")).toBe("script-src 'self'");
  });
});
