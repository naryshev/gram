import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(webRoot, "dist");

const FORBIDDEN = [
  "gram-bubbles",
  "gram-self-bubbles",
  "Connect a Hedera wallet",
  "Tap to enter",
  "Friend requests",
];

function collectJs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJs(path));
    else if (entry.name.endsWith(".js")) out.push(path);
  }
  return out;
}

function scriptsFromHtml(html: string): string[] {
  return [...html.matchAll(/src="([^"]+\.js)"/g)].map((match) => match[1]!);
}

describe("embed bundle isolation", () => {
  it("does not import the signed-in app shell from embed sources", () => {
    const embedMain = readFileSync(join(webRoot, "src/embed/main.tsx"), "utf8");
    const embedApp = readFileSync(join(webRoot, "src/embed/EmbedApp.tsx"), "utf8");
    const pair = readFileSync(join(webRoot, "src/embed/pair-wallet.ts"), "utf8");
    for (const source of [embedMain, embedApp, pair]) {
      expect(source).not.toMatch(/from ["'].*\/App(\.js)?["']/);
      expect(source).not.toContain("createLiveRuntime");
      expect(source).not.toContain("chat-service");
      expect(source).not.toContain("boot-app");
    }
  });

  it("keeps the built embed entry free of signed-in app modules", () => {
    const embedHtmlPath = join(dist, "embed.html");
    expect(existsSync(embedHtmlPath), "run the web build before this test").toBe(true);
    const html = readFileSync(embedHtmlPath, "utf8");
    expect(html).toContain("Connect wallet");
    expect(html).not.toContain("crossorigin");
    const pending = scriptsFromHtml(html).map((src) =>
      src.startsWith("/") ? join(dist, src.slice(1)) : join(dist, src),
    );
    const seen = new Set<string>();
    const files: string[] = [];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file) || !existsSync(file)) continue;
      seen.add(file);
      files.push(file);
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(/from\s*["'](\.\/[^"']+\.js)["']/g)) {
        pending.push(join(dirname(file), match[1]!));
      }
      for (const match of text.matchAll(/import\(["'`](\.\/[^"'`]+\.js)["'`]\)/g)) {
        pending.push(join(dirname(file), match[1]!));
      }
      for (const match of text.matchAll(/assets\/[A-Za-z0-9._-]+\.js/g)) {
        pending.push(join(dist, match[0]!));
      }
    }
    expect(files.length).toBeGreaterThan(0);
    const blob = files.map((file) => readFileSync(file, "utf8")).join("\n");
    for (const marker of FORBIDDEN) {
      expect(blob, marker).not.toContain(marker);
    }
    expect(files.some((file) => file.includes("boot-app"))).toBe(false);
    expect(files.some((file) => /(^|\/)crypto-/.test(file))).toBe(false);
    expect(blob).not.toContain("ts-mls");
    expect(blob).not.toContain("gram-keystore");
    expect(blob).toContain("hedera-iframe-connect");
    const mainHtml = readFileSync(join(dist, "index.html"), "utf8");
    expect(mainHtml).not.toContain("embed.html");
    expect(collectJs(join(dist, "assets")).length).toBeGreaterThan(0);
  });
});
