import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const apps = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const html = readFileSync(join(apps, "web/public/frame-diag.html"), "utf8");
const script = readFileSync(join(apps, "web/public/frame-diag.js"), "utf8");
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
  redirects: Array<Omit<Rule, "headers"> & { destination: string; permanent: boolean }>;
};

function matches(rule: Omit<Rule, "headers">, host: string, path: string): boolean {
  const condition = (c: Condition) => {
    if (c.type !== "host") throw new Error("Unexpected condition " + c.type);
    return c.value === host;
  };
  let source = rule.source;
  if (source.includes("(?!")) {
    source = "^" + source + "$";
  } else {
    if (source !== "/(.*)") {
      // Vercel matches literal dots exactly, as verified with its route compiler.
      if (!source.includes(":file(")) source = source.replace(/\./g, "\\.");
    }
    source = source.replace(/:file\((.*)\)/, "($1)");
    source = "^" + source + "$";
  }
  return (
    new RegExp(source).test(path) &&
    (rule.has ?? []).every(condition) &&
    !(rule.missing ?? []).some(condition)
  );
}

function effective(host: string, path: string) {
  const matching = config.headers.filter((rule) => matches(rule, host, path));
  const headers = new Map<string, string>();
  for (const rule of matching) {
    for (const header of rule.headers) headers.set(header.key.toLowerCase(), header.value);
  }
  return { matching, headers };
}

describe("standalone diagnostic page routing", () => {
  it.each(appHosts)("overrides headers only for the exact diagnostic path on %s", (host) => {
    const { matching, headers } = effective(host, "/frame-diag.html");
    const last = matching[matching.length - 1]!;
    expect(last.source).toBe("/frame-diag.html");
    expect(last.has).toEqual([{ type: "host", value: host }]);
    expect(config.headers.indexOf(last)).toBeGreaterThan(
      config.headers.findIndex(
        (rule) => rule.source === "/(.*)" && rule.has?.some((c) => c.value === host),
      ),
    );
    const csp = (headers.get("content-security-policy") ?? "")
      .split(";")
      .map((part) => part.trim());
    expect(csp).toEqual([
      "default-src 'none'",
      "script-src 'self'",
      "connect-src https://gram-api-production.up.railway.app",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ]);
    expect(headers.has("x-frame-options")).toBe(false);
    expect(headers.get("cache-control")).toBe("no-store");

    for (const path of [
      "/",
      "/index.html",
      "/chats",
      "/frame-diag",
      "/frame-diag.js",
      "/frame-diagXhtml",
      "/frame-diag.html/extra",
      "/frame-diag.html/",
      "/nested/frame-diag.html",
      "/web/dist/frame-diag.html",
      "/FRAME-DIAG.HTML",
    ]) {
      const other = effective(host, path).headers;
      expect(other.get("content-security-policy"), path).toContain("frame-ancestors 'none'");
      expect(other.get("x-frame-options"), path).toBe("DENY");
      expect(other.get("content-security-policy"), path).toContain("report-uri ");
    }

    for (const file of ["frame-diag.html", "frame-diag.js"]) {
      const rewrite = config.rewrites.find((rule) => matches(rule, host, "/" + file));
      expect(rewrite?.destination).toBe("/web/dist/" + file);
      expect(config.redirects.some((rule) => matches(rule, host, "/" + file))).toBe(false);
    }
  });

  it.each(["usegram.app", "www.usegram.app", "gram-preview.vercel.app"])(
    "does not serve or relax the diagnostic page on %s",
    (host) => {
      for (const file of ["frame-diag.html", "frame-diag.js"]) {
        expect(
          config.rewrites.some(
            (rule) => matches(rule, host, "/" + file) && rule.destination === "/web/dist/" + file,
          ),
        ).toBe(false);
        expect(config.redirects.find((rule) => matches(rule, host, "/" + file))?.destination).toBe(
          "/404.html",
        );
        expect(
          config.redirects.find((rule) => matches(rule, host, "/web/dist/" + file))?.destination,
        ).toBe("/404.html");
      }
      const headers = effective(host, "/frame-diag.html").headers;
      expect(headers.get("x-frame-options")).toBe("DENY");
      expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    },
  );

  it("limits the relaxed framing policy to diagnostic and embed rules on the app hosts", () => {
    const relaxed = config.headers.filter((rule) =>
      rule.headers.some(
        (h) => h.key === "Content-Security-Policy" && !h.value.includes("frame-ancestors"),
      ),
    );
    expect(relaxed.map((rule) => [rule.source, rule.has])).toEqual([
      ...appHosts.map((host) => ["/frame-diag.html", [{ type: "host", value: host }]]),
      ...appHosts.flatMap((host) =>
        ["/embed", "/embed/", "/embed.html", "/embed.html/"].map((source) => [
          source,
          [{ type: "host", value: host }],
        ]),
      ),
    ]);
  });
});

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups) clean();
  cleanups = [];
  vi.useRealTimers();
});

function load(options?: { url?: string; framed?: boolean; fail?: boolean }) {
  vi.useFakeTimers();
  const doc = new DOMParser().parseFromString(html, "text/html");
  const url = new URL(options?.url ?? "https://app.usegram.app/frame-diag.html");
  const events = new EventTarget();
  const query = vi.fn();
  const parent = { postMessage: query };
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: !options?.fail,
  }));
  const framed = options?.framed !== false;
  const facade: Record<string, unknown> = {
    location: {
      hostname: url.hostname,
      pathname: url.pathname,
      origin: url.origin,
      ancestorOrigins: ["capacitor://localhost", "https://localhost"],
    },
    navigator: window.navigator,
    fetch: fetchMock,
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  facade.self = facade;
  facade.top = framed ? parent : facade;
  facade.parent = framed ? parent : facade;
  new Function("window", "document", script)(facade, {
    referrer: "https://referrer.example/private?token=secret",
    getElementById: doc.getElementById.bind(doc),
    createElement: doc.createElement.bind(doc),
  });
  cleanups.push(() => vi.clearAllTimers());

  function message(type: string, source: unknown = parent, origin = "capacitor://localhost") {
    const event = new MessageEvent("message", {
      data: { type, metadata: { accountId: "0.0.12345" } },
      origin,
    });
    Object.defineProperty(event, "source", { value: source });
    events.dispatchEvent(event);
  }
  return {
    w: { document: doc, navigator: window.navigator },
    query,
    parent,
    fetchMock,
    message,
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("standalone diagnostic page", () => {
  it("contains only a separate script and no application code", () => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const scripts = Array.from(doc.querySelectorAll("script"));
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.getAttribute("src")).toBe("/frame-diag.js");
    expect(scripts[0]?.textContent).toBe("");
    expect(script).not.toMatch(/document\.cookie|localStorage|sessionStorage|ethereum/);
  });

  it("records the parent response origin and posts once without credentials", async () => {
    const t = load();
    expect(t.query).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.query.mock.calls[0])).toBe(
      JSON.stringify([{ type: "hedera-iframe-query" }, "*"]),
    );
    t.message("other");
    t.message("hedera-iframe-response", {}, "https://unrelated.example");
    expect(t.fetchMock).not.toHaveBeenCalled();

    t.message("hedera-iframe-response");
    t.message("hedera-iframe-response");
    vi.advanceTimersByTime(2000);
    await flush();

    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = t.fetchMock.mock.calls[0]!;
    expect(url).toBe("https://gram-api-production.up.railway.app/v1/frame-diag");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      diagnosticPage: true,
      framed: true,
      parentDiffers: true,
      ancestorOrigins: ["capacitor://localhost", "https://localhost"],
      referrerOrigin: "https://referrer.example",
      userAgent: t.w.navigator.userAgent.slice(0, 512),
      hederaIframeResponse: true,
      hederaIframeResponseOrigin: "capacitor://localhost",
      origin: "https://app.usegram.app",
      timestamp: expect.any(String),
    });
    expect(t.w.document.getElementById("status")?.textContent).toBe(
      "Diagnostic sent, you can close this",
    );
    expect(t.w.document.getElementById("ancestors")?.textContent).toContain(
      "capacitor://localhost",
    );
    expect(t.w.document.getElementById("response")?.textContent).toBe("capacitor://localhost");
  });

  it("posts after one second when no parent response arrives", async () => {
    const t = load({ fail: true });
    vi.advanceTimersByTime(999);
    expect(t.fetchMock).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await flush();
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(t.fetchMock.mock.calls[0]![1].body))).toMatchObject({
      hederaIframeResponse: false,
      hederaIframeResponseOrigin: "",
    });
    t.message("hedera-iframe-response");
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(t.w.document.getElementById("status")?.textContent).toContain(
      "Diagnostic could not be sent",
    );
  });

  it("posts from a top-level diagnostic load", () => {
    const t = load({ framed: false, url: "https://www.app.usegram.app/frame-diag.html" });
    vi.advanceTimersByTime(1000);
    expect(t.fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(t.fetchMock.mock.calls[0]![1].body))).toMatchObject({
      framed: false,
      parentDiffers: false,
    });
  });

  it.each([
    "https://www.usegram.app/frame-diag.html",
    "https://app.usegram.app/web/dist/frame-diag.html",
  ])("does nothing at %s", (url) => {
    const t = load({ url });
    vi.advanceTimersByTime(1000);
    expect(t.query).not.toHaveBeenCalled();
    expect(t.fetchMock).not.toHaveBeenCalled();
  });
  it("shows that diagnostics expired after the sunset", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-31T00:00:00Z"));
    const t = load();
    vi.advanceTimersByTime(1000);
    expect(t.query).not.toHaveBeenCalled();
    expect(t.fetchMock).not.toHaveBeenCalled();
    expect(t.w.document.getElementById("status")?.textContent).toBe("Diagnostic expired");
  });
});
