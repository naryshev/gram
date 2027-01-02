import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "../src/state/session.js";
import { renderApp } from "./render-app.js";

const repoAppsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("launch hardening — legal, 404, security headers & SEO", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders the Privacy Policy page at /privacy", () => {
    renderApp("/privacy");
    expect(screen.getByTestId("privacy-page")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Privacy Policy/i })).toBeInTheDocument();
    expect(screen.getByText(/You sign in with your Hedera wallet/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Terms & Conditions/i })).toHaveAttribute(
      "href",
      "/terms",
    );
  });

  it("renders the Terms & Conditions page at /terms", () => {
    renderApp("/terms");
    expect(screen.getByTestId("terms-page")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Terms & Conditions/i })).toBeInTheDocument();
    expect(screen.getByText(/cannot be reversed/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Privacy Policy/i })).toHaveAttribute(
      "href",
      "/privacy",
    );
  });

  it("renders the branded 404 page for unknown routes", () => {
    renderApp("/does-not-exist-anywhere");
    expect(screen.getByTestId("not-found-page")).toBeInTheDocument();
    expect(screen.getByText(/404 · Not Found/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to Chats/i })).toHaveAttribute("href", "/chats");
  });

  it("exposes Privacy Policy and Terms & Conditions links in Settings", () => {
    renderApp("/settings/help");
    expect(screen.getByRole("link", { name: /Privacy Policy/i })).toHaveAttribute(
      "href",
      "/privacy",
    );
    expect(screen.getByRole("link", { name: /Terms & Conditions/i })).toHaveAttribute(
      "href",
      "/terms",
    );
  });

  it("configures production HTTP security headers and strict CSP in apps/vercel.json", () => {
    const raw = readFileSync(join(repoAppsDir, "vercel.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      headers: Array<{
        source: string;
        has?: Array<{ type: string; value: string }>;
        missing?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
      rewrites: Array<{ source: string; destination: string }>;
    };

    expect(Array.isArray(parsed.headers)).toBe(true);
    const webRule = parsed.headers.find((h) => h.has?.some((c) => c.value === "app.usegram.app"));
    expect(webRule).toBeDefined();

    const byKey = new Map(webRule!.headers.map((h) => [h.key, h.value]));
    expect(byKey.get("Strict-Transport-Security")).toContain("max-age=63072000");
    expect(byKey.get("X-Content-Type-Options")).toBe("nosniff");
    expect(byKey.get("X-Frame-Options")).toBe("DENY");
    expect(byKey.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(byKey.get("Permissions-Policy")).toContain("camera=()");

    const csp = byKey.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("report-uri ");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("https://gram-api-production.up.railway.app");
    expect(csp).toContain("https://mainnet-public.mirrornode.hedera.com");
    expect(csp).toContain("https://*.walletconnect.com");
    expect(csp).toContain("https://*.reown.com");
    expect(csp).toContain("https://*.amazonaws.com");
    expect(csp).not.toMatch(/connect-src[^;]*\shttps:\s/);
    expect(csp).not.toMatch(/connect-src[^;]*\swss:\s/);
    expect(csp).not.toContain("localhost");

    expect(
      parsed.rewrites.some(
        (r) => r.source === "/privacy" && r.destination === "/landing/privacy/index.html",
      ),
    ).toBe(true);
    expect(
      parsed.rewrites.some(
        (r) => r.source === "/terms" && r.destination === "/landing/terms/index.html",
      ),
    ).toBe(true);
  });

  it("keeps landing and other non-app hosts on DENY and frame-ancestors none", () => {
    const parsed = JSON.parse(readFileSync(join(repoAppsDir, "vercel.json"), "utf8")) as {
      headers: Array<{
        source: string;
        has?: Array<{ type: string; value: string }>;
        missing?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    const defaults = parsed.headers.filter((rule) => !rule.has);
    expect(defaults).toHaveLength(1);
    const rule = defaults[0]!;
    const byKey = new Map(rule.headers.map((h) => [h.key, h.value]));
    expect(byKey.get("X-Frame-Options")).toBe("DENY");
    expect(byKey.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(byKey.get("Content-Security-Policy")).not.toContain("wallet.hashpack.app");
    const missingHosts = (rule.missing ?? []).filter((c) => c.type === "host").map((c) => c.value);
    expect(missingHosts).toEqual(["app.usegram.app", "www.app.usegram.app"]);
  });

  it("sets the app and www app hosts with DENY and frame-ancestors none", () => {
    const parsed = JSON.parse(readFileSync(join(repoAppsDir, "vercel.json"), "utf8")) as {
      headers: Array<{
        source?: string;
        has?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    for (const host of ["app.usegram.app", "www.app.usegram.app"]) {
      const rule = parsed.headers.find(
        (h) => h.source?.includes("(?!") && h.has?.some((c) => c.value === host),
      );
      expect(rule, host).toBeDefined();
      const byKey = new Map(rule!.headers.map((h) => [h.key, h.value]));
      expect(byKey.get("X-Frame-Options"), host).toBe("DENY");
      const csp = byKey.get("Content-Security-Policy") ?? "";
      const ancestors = csp
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("frame-ancestors"));
      expect(ancestors, host).toBe("frame-ancestors 'none'");
    }
  });

  it("enables CSP reporting only on the app and www app hosts", () => {
    const parsed = JSON.parse(readFileSync(join(repoAppsDir, "vercel.json"), "utf8")) as {
      headers: Array<{
        has?: Array<{ type: string; value: string }>;
        headers: Array<{ key: string; value: string }>;
      }>;
    };
    const endpoint = "https://gram-api-production.up.railway.app/v1/csp-report";
    const appHosts = ["app.usegram.app", "www.app.usegram.app"];
    let checked = 0;
    for (const rule of parsed.headers) {
      const byKey = new Map(rule.headers.map((h) => [h.key, h.value]));
      const csp = byKey.get("Content-Security-Policy") ?? "";
      const directives = csp.split(";").map((part) => part.trim());
      const isApp = rule.has?.some((c) => c.type === "host" && appHosts.includes(c.value));
      const source = (rule as { source?: string }).source ?? "";
      if (isApp && (source === "/frame-diag.html" || source.startsWith("/embed") || !csp)) {
        continue;
      }
      if (isApp) {
        checked++;
        expect(directives).toContain("frame-ancestors 'none'");
        expect(directives).toContain("report-uri " + endpoint);
        expect(directives).toContain("report-to csp-endpoint");
        expect(byKey.get("Reporting-Endpoints")).toBe('csp-endpoint="' + endpoint + '"');
      } else {
        expect(csp).not.toContain("report-uri");
        expect(csp).not.toContain("report-to");
        expect(byKey.has("Reporting-Endpoints")).toBe(false);
      }
    }
    expect(checked).toBe(2);
  });

  it("tightens apps/web/index.html CSP and adds SEO/social/favicon metadata", () => {
    const html = readFileSync(join(repoAppsDir, "web/index.html"), "utf8");
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).not.toContain("frame-ancestors");
    expect(html).not.toContain("localhost");
    expect(html).not.toMatch(/connect-src[^"]* https: /);
    expect(html).not.toMatch(/connect-src[^"]* wss: /);
    expect(html).toContain('rel="preconnect" href="https://fonts.googleapis.com"');
    expect(html).toContain('rel="preconnect" href="https://fonts.gstatic.com"');
    expect(html).toContain('property="og:image" content="https://app.usegram.app/og-image-v2.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
    expect(html).toContain('rel="manifest" href="/site.webmanifest?v=2"');
  });

  it("cleans leftover dev artifacts from apps/landing/index.html and links legal pages", () => {
    const html = readFileSync(join(repoAppsDir, "landing/index.html"), "utf8");
    expect(html).not.toContain("claude:search");
    expect(html).not.toContain("window.claude");
    expect(html).not.toContain("in development");
    expect(html).toContain('href="https://app.usegram.app">Open Gram</a>');
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
    expect(html).toContain('property="og:image" content="https://usegram.app/og-image-v2.png"');
    expect(html).toContain('name="twitter:card" content="summary_large_image"');
  });
});
