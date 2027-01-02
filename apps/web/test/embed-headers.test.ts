import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const apps = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const appHosts = ["app.usegram.app", "www.app.usegram.app"];

type Condition = { type: string; value: string };
interface Rule {
  source: string;
  has?: Condition[];
  missing?: Condition[];
  headers: Array<{ key: string; value: string }>;
}
const config = JSON.parse(readFileSync(join(apps, "vercel.json"), "utf8")) as {
  headers: Rule[];
  rewrites: Array<Omit<Rule, "headers"> & { destination: string }>;
};

function sourceToRegExp(source: string): RegExp {
  if (source.includes("(?!")) return new RegExp("^" + source + "$");
  let pattern = source;
  if (pattern !== "/(.*)") {
    if (!pattern.includes(":file(")) pattern = pattern.replace(/\./g, "\\.");
  }
  pattern = pattern.replace(/:file\((.*)\)/, "($1)");
  return new RegExp("^" + pattern + "$");
}

function matches(rule: Omit<Rule, "headers">, host: string, path: string): boolean {
  const condition = (c: Condition) => {
    if (c.type !== "host") throw new Error("Unexpected condition " + c.type);
    return c.value === host;
  };
  return (
    sourceToRegExp(rule.source).test(path) &&
    (rule.has ?? []).every(condition) &&
    !(rule.missing ?? []).some(condition)
  );
}

function effective(host: string, path: string) {
  const headers = new Map<string, string>();
  for (const rule of config.headers) {
    if (!matches(rule, host, path)) continue;
    for (const header of rule.headers) headers.set(header.key.toLowerCase(), header.value);
  }
  return headers;
}

function frameAncestors(csp: string): string | undefined {
  return csp
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("frame-ancestors"));
}

describe("embed and app framing headers", () => {
  it.each(appHosts)("denies framing on app routes and permits only the embed entry on %s", (host) => {
    for (const path of [
      "/",
      "/index.html",
      "/chats",
      "/chats/0.0.99",
      "/connect",
      "/settings",
      "/devices",
      "/groups/1",
      "/embed/extra",
      "/embedded",
      "/assets/app.js",
    ]) {
      const headers = effective(host, path);
      expect(headers.get("x-frame-options"), path).toBe("DENY");
      expect(frameAncestors(headers.get("content-security-policy") ?? ""), path).toBe(
        "frame-ancestors 'none'",
      );
    }

    for (const path of ["/embed/chat", "/embed/chat/", "/embed-chat.html", "/embed-chat.html/"]) {
      const headers = effective(host, path);
      expect(headers.has("x-frame-options"), path).toBe(false);
      expect(headers.has("content-security-policy"), path).toBe(false);
    }

    for (const path of ["/embed", "/embed/", "/embed.html", "/embed.html/"]) {
      const headers = effective(host, path);
      expect(headers.has("x-frame-options"), path).toBe(false);
      expect(frameAncestors(headers.get("content-security-policy") ?? ""), path).toBeUndefined();
      expect(headers.get("content-security-policy"), path).toContain("script-src 'self'");
      const rewrite = config.rewrites.find((rule) => matches(rule, host, path));
      expect(rewrite?.destination, path).toBe("/web/dist/embed.html");
    }
  });

  it.each(["usegram.app", "www.usegram.app", "gram-preview.vercel.app"])(
    "keeps landing and preview hosts on DENY for %s",
    (host) => {
      for (const path of ["/", "/embed", "/embed.html", "/chats"]) {
        const headers = effective(host, path);
        expect(headers.get("x-frame-options"), path).toBe("DENY");
        expect(headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      }
    },
  );

  it.each(["usegram.app", "www.usegram.app"])("keeps landing embed chat on DENY for %s", (host) => {
    for (const path of ["/embed/chat", "/embed/chat/", "/embed-chat.html"]) {
      const headers = effective(host, path);
      expect(headers.get("x-frame-options"), path).toBe("DENY");
      expect(headers.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
    }
  });

  it("leaves preview embed chat framing headers to middleware", () => {
    const headers = effective("gram-preview.vercel.app", "/embed/chat");
    expect(headers.has("x-frame-options")).toBe(false);
    expect(headers.has("content-security-policy")).toBe(false);
  });
});
