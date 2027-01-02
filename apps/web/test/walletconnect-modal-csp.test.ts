import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const apps = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const webRequire = createRequire(join(apps, "web/package.json"));
const modalRequire = createRequire(webRequire.resolve("@walletconnect/modal/package.json"));
const modalUiPath = modalRequire.resolve("@walletconnect/modal-ui");
const modalUi = readFileSync(modalUiPath, "utf8");
const repoRoot = resolve(apps, "..");

function pnpmFile(prefix: string, relative: string): string {
  const dir = readdirSync(join(repoRoot, "node_modules/.pnpm")).find((name) => name.startsWith(prefix));
  if (!dir) throw new Error(`Missing ${prefix} in the pnpm store`);
  return join(repoRoot, "node_modules/.pnpm", dir, relative);
}

const APP_STYLE_SRC = "style-src 'self' https://fonts.googleapis.com";
const EMBED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://*.walletconnect.com https://*.walletconnect.org wss://*.walletconnect.com wss://*.walletconnect.org https://*.reown.com wss://*.reown.com https://*.web3modal.org https://*.web3modal.com; frame-src https://*.walletconnect.com https://*.walletconnect.org https://*.reown.com; object-src 'none'; base-uri 'self'; form-action 'self'";

function directive(csp: string, name: string): string | undefined {
  return csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(name + " "));
}

describe("WalletConnect modal CSP", () => {
  it("resolves the patched modal through @walletconnect/modal", () => {
    expect(modalUiPath).toContain("@walletconnect/modal-ui");
    expect(modalUi).toContain('frame.style.setProperty("width"');
    expect(modalUi).toContain("adoptedStyleSheets");
    expect(modalUi).not.toContain('style="${`width: ${this.size}px`}"');
  });

  it("leaves app and embed CSP unchanged from main", () => {
    const config = JSON.parse(readFileSync(join(apps, "vercel.json"), "utf8")) as {
      headers: Array<{
        source?: string;
        has?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    const appRules = config.headers.filter(
      (rule) =>
        rule.source?.includes("(?!") &&
        rule.has?.some((item) => item.value === "app.usegram.app" || item.value === "www.app.usegram.app"),
    );
    expect(appRules.length).toBe(2);
    for (const rule of appRules) {
      const csp = rule.headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
      expect(directive(csp, "script-src")).toBe("script-src 'self'");
      expect(directive(csp, "style-src")).toBe(APP_STYLE_SRC);
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("style-src-elem");
      expect(csp).not.toContain("style-src-attr");
    }

    const embedRules = config.headers.filter((rule) => rule.source?.startsWith("/embed"));
    expect(embedRules.length).toBeGreaterThan(0);
    for (const rule of embedRules) {
      const csp = rule.headers.find((header) => header.key === "Content-Security-Policy")?.value ?? "";
      expect(csp.startsWith(EMBED_CSP), rule.source).toBe(true);
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("style-src-elem");
      expect(csp).not.toContain("style-src-attr");
    }

    const embedHtml = readFileSync(join(apps, "web/embed.html"), "utf8");
    expect(embedHtml).toContain(`content="${EMBED_CSP}"`);
    const indexHtml = readFileSync(join(apps, "web/index.html"), "utf8");
    expect(indexHtml).toContain(APP_STYLE_SRC);
    expect(indexHtml).not.toContain("unsafe-inline");
    expect(indexHtml).not.toContain("style-src-elem");
    expect(indexHtml).not.toContain("style-src-attr");
  });

  it("renders the modal on an app-route CSP with zero violations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gram-modal-csp-"));
    const entry = `const violations = [];
document.addEventListener("securitypolicyviolation", (event) => {
  violations.push(event.effectiveDirective + " " + event.blockedURI);
});
await import(${JSON.stringify(modalUiPath)});
const qr = document.createElement("wcm-qrcode");
qr.uri = "wc:gram-csp-test";
qr.size = 240;
document.body.append(qr);
const modal = document.createElement("wcm-modal");
document.body.append(modal);
await qr.updateComplete;
await modal.updateComplete;
await new Promise((resolve) => setTimeout(resolve, 300));
const frame = qr.shadowRoot?.querySelector("div");
document.body.dataset.violations = JSON.stringify(violations);
document.body.dataset.qrWidth = frame?.style.width ?? "";
document.body.dataset.qrStyleAttr = frame?.getAttribute("style") ?? "";
document.body.dataset.modalAdopted = String(modal.shadowRoot?.adoptedStyleSheets.length ?? 0);
document.body.dataset.modalStyleTags = String(modal.shadowRoot?.querySelectorAll("style").length ?? -1);
document.body.dataset.adopted = String(qr.shadowRoot?.adoptedStyleSheets.length ?? 0);
document.body.dataset.styleTags = String(qr.shadowRoot?.querySelectorAll("style").length ?? -1);
document.body.dataset.ready = "1";
`;
    const entryPath = join(dir, "entry.js");
    writeFileSync(entryPath, entry);
    // esbuild cannot run inside jsdom, so bundle in a real Node process.
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { build } from ${JSON.stringify(pathToFileURL(pnpmFile("esbuild@0.28.2", "node_modules/esbuild/lib/main.js")).href)};
         await build({ entryPoints: [${JSON.stringify(entryPath)}], bundle: true, format: "esm", outfile: ${JSON.stringify(join(dir, "modal.js"))}, platform: "browser", logLevel: "silent" });`,
      ],
      { encoding: "utf8" },
    );

    const csp = readFileSync(join(apps, "web/index.html"), "utf8").match(/content="([^"]*style-src[^"]*)"/)?.[1];
    expect(csp).toBeTruthy();
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body><script type="module" src="/modal.js"></script></body></html>`,
    );

    const server = createServer((request, response) => {
      const file = request.url === "/modal.js" ? "modal.js" : "index.html";
      response.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html");
      response.end(readFileSync(join(dir, file)));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server did not bind");
    try {
      const puppeteerPath = pathToFileURL(
        pnpmFile("puppeteer-core@26.1.0", "node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js"),
      ).href;
      const result = await execFileAsync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import puppeteer from ${JSON.stringify(puppeteerPath)};
           const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
           const page = await browser.newPage();
           const violations = [];
           page.on("console", (msg) => { if (/Content Security Policy|inline style/i.test(msg.text())) violations.push(msg.text()); });
           await page.goto(${JSON.stringify(`http://127.0.0.1:${address.port}/`)}, { waitUntil: "networkidle0" });
           await page.waitForSelector("body[data-ready='1']", { timeout: 10000 });
           const data = await page.evaluate(() => ({ ...document.body.dataset, consoleViolations: undefined }));
           await browser.close();
           console.log(JSON.stringify({ data, violations }));`,
        ],
        { encoding: "utf8", timeout: 30000 },
      );
      const parsed = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as {
        data: Record<string, string>;
        violations: string[];
      };
      expect(parsed.data.ready).toBe("1");
      expect(parsed.data.violations).toBe("[]");
      expect(parsed.violations).toEqual([]);
      expect(parsed.data.qrWidth).toBe("240px");
      // CSSOM writes show up on the style attribute, but they are not inline-style CSP violations.
      expect(parsed.data.qrStyleAttr).toContain("width: 240px");
      expect(Number(parsed.data.adopted)).toBeGreaterThan(0);
      expect(parsed.data.styleTags).toBe("0");
      expect(Number(parsed.data.modalAdopted)).toBeGreaterThan(0);
      expect(parsed.data.modalStyleTags).toBe("0");
    } finally {
      server.close();
    }
  });
});
