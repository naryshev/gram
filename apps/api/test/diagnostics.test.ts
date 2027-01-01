import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupApi } from "./helpers.js";

const legacy = {
  "csp-report": {
    "document-uri": "https://app.usegram.app/",
    referrer: "https://mobile.example/",
    "violated-directive": "frame-ancestors https://wallet.hashpack.app",
    "effective-directive": "frame-ancestors",
    "blocked-uri": "https://app.usegram.app/",
    "source-file": "https://mobile.example/app.js",
  },
};

const diag = {
  framed: true,
  ancestorOrigins: ["capacitor://localhost/path?secret=1", "https://mobile.example/a?b=c"],
  referrerOrigin: "https://mobile.example/private?account=0.0.1",
  userAgent: "HashPack/1.0 iOS",
  ethereum: false,
  hashconnect: true,
  origin: "https://app.usegram.app",
  timestamp: "2026-12-31T12:00:00.000Z",
};

describe("frame diagnostics", () => {
  let ctx: Awaited<ReturnType<typeof setupApi>>;
  let logs: ReturnType<typeof vi.spyOn>;
  let ipCounter = 1;
  let ip: string;

  beforeAll(async () => {
    ctx = await setupApi();
  });
  beforeEach(() => {
    ip = "192.0.2." + String(ipCounter++);
    logs = vi.spyOn(ctx.app.log, "info");
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (ctx) {
      await ctx.app.close();
      await ctx.sql.end();
    }
  });

  function post(
    url: string,
    body: unknown,
    contentType: string,
    headers: Record<string, string> = {},
    remoteAddress = ip,
  ) {
    return ctx.app.inject({
      method: "POST",
      url,
      remoteAddress,
      headers: {
        "content-type": contentType,
        "user-agent": "HashPack/1.0 Android",
        ...headers,
      },
      payload: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  function reports(tag: string): Record<string, unknown>[] {
    return logs.mock.calls
      .map((call: unknown[]) => call[0])
      .filter(
        (entry: unknown): entry is Record<string, unknown> =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as Record<string, unknown>).tag === tag,
      );
  }

  it("logs an unauthenticated legacy CSP report", async () => {
    const res = await post("/v1/csp-report", legacy, "application/csp-report", {
      origin: "https://mobile.example",
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    expect(reports("csp_violation")).toEqual([
      {
        tag: "csp_violation",
        effectiveDirective: "frame-ancestors",
        violatedDirective: "frame-ancestors https://wallet.hashpack.app",
        blockedUri: "https://app.usegram.app/",
        documentUri: "https://app.usegram.app/",
        referrer: "https://mobile.example/",
        sourceFile: "https://mobile.example/app.js",
        userAgent: "HashPack/1.0 Android",
        requestOrigin: "https://mobile.example",
        ipHash: expect.stringMatching(/^[a-f0-9]{16}$/),
      },
    ]);
    expect(JSON.stringify(reports("csp_violation"))).not.toContain(ip);
  });

  it("logs each CSP report from a Reporting API batch", async () => {
    const item = {
      type: "csp-violation",
      url: "https://app.usegram.app/",
      body: {
        documentURL: "https://app.usegram.app/",
        referrer: "https://mobile.example",
        blockedURL: "https://mobile.example",
        effectiveDirective: "frame-ancestors",
        sourceFile: "https://mobile.example/index.js",
      },
    };
    const res = await post(
      "/v1/csp-report",
      [item, { type: "deprecation", body: {} }, item],
      "application/reports+json; charset=utf-8",
      { origin: "null" },
    );
    expect(res.statusCode).toBe(204);
    expect(reports("csp_violation")).toHaveLength(2);
    expect(reports("csp_violation")[0]).toMatchObject({
      effectiveDirective: "frame-ancestors",
      blockedUri: "https://mobile.example",
      documentUri: "https://app.usegram.app/",
      referrer: "https://mobile.example",
      sourceFile: "https://mobile.example/index.js",
      userAgent: "HashPack/1.0 Android",
    });
  });

  it("truncates logged fields and ignores non-string values", async () => {
    const long = "x".repeat(1000);
    const res = await post(
      "/v1/csp-report",
      {
        "csp-report": {
          "effective-directive": long,
          "violated-directive": long,
          "blocked-uri": long,
          "document-uri": long,
          referrer: long,
          "source-file": long,
        },
      },
      "application/csp-report",
      { "user-agent": long },
    );
    expect(res.statusCode).toBe(204);
    for (const field of [
      "effectiveDirective",
      "violatedDirective",
      "blockedUri",
      "documentUri",
      "referrer",
      "sourceFile",
      "userAgent",
    ]) {
      expect(reports("csp_violation")[0]?.[field]).toBe("x".repeat(512));
    }

    const other = await post(
      "/v1/csp-report",
      { "csp-report": { "blocked-uri": { nested: "value" } } },
      "application/csp-report",
    );
    expect(other.statusCode).toBe(204);
    expect(reports("csp_violation")[1]?.blockedUri).toBe("");
  });

  it.each(["text/plain;charset=UTF-8", "application/json"])(
    "logs whitelisted frame diagnostics from %s",
    async (contentType) => {
      const res = await post(
        "/v1/frame-diag",
        { ...diag, accountId: "0.0.12345", userAgent: "u".repeat(800) },
        contentType,
      );
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
      expect(reports("frame_diag")).toEqual([
        {
          tag: "frame_diag",
          framed: true,
          ancestorOrigins: ["capacitor://localhost", "https://mobile.example"],
          referrerOrigin: "https://mobile.example",
          userAgent: "u".repeat(512),
          ethereum: false,
          hashconnect: true,
          origin: "https://app.usegram.app",
          timestamp: diag.timestamp,
          ipHash: expect.stringMatching(/^[a-f0-9]{16}$/),
        },
      ]);
      expect(JSON.stringify(reports("frame_diag"))).not.toContain(ip);
    },
  );

  it("logs static diagnostic page data", async () => {
    const payload = {
      diagnosticPage: true,
      framed: true,
      ancestorOrigins: ["capacitor://localhost"],
      referrerOrigin: "",
      userAgent: "HashPack iOS",
      hederaIframeResponse: true,
      hederaIframeResponseOrigin: "capacitor://localhost/private?secret=1",
      origin: "https://app.usegram.app",
      timestamp: diag.timestamp,
      metadata: { accountId: "0.0.12345" },
    };
    expect((await post("/v1/frame-diag", payload, "text/plain")).statusCode).toBe(204);
    expect(reports("frame_diag")).toEqual([
      {
        tag: "frame_diag",
        diagnosticPage: true,
        framed: true,
        ancestorOrigins: ["capacitor://localhost"],
        referrerOrigin: "",
        userAgent: "HashPack iOS",
        hederaIframeResponse: true,
        hederaIframeResponseOrigin: "capacitor://localhost",
        origin: "https://app.usegram.app",
        timestamp: diag.timestamp,
        ipHash: expect.stringMatching(/^[a-f0-9]{16}$/),
      },
    ]);
    const invalid = await post(
      "/v1/frame-diag",
      { ...payload, hederaIframeResponse: "yes" },
      "text/plain",
    );
    expect(invalid.statusCode).toBe(400);
    expect(reports("frame_diag")).toHaveLength(1);
  });

  it.each([
    ["/v1/csp-report", "application/csp-report"],
    ["/v1/csp-report", "application/reports+json"],
    ["/v1/frame-diag", "text/plain"],
  ])("limits %s (%s) body size", async (url, contentType) => {
    const res = await post(url, { padding: "x".repeat(16 * 1024) }, contentType);
    expect(res.statusCode).toBe(413);
    expect(reports("csp_violation")).toHaveLength(0);
    expect(reports("frame_diag")).toHaveLength(0);
  });

  it.each([
    ["/v1/csp-report", "application/csp-report", "{"],
    ["/v1/csp-report", "application/csp-report", "{}"],
    ["/v1/csp-report", "application/reports+json", "[1]"],
    ["/v1/csp-report", "application/reports+json", JSON.stringify([{ type: "csp-violation" }])],
    [
      "/v1/csp-report",
      "application/reports+json",
      JSON.stringify(Array(21).fill({ type: "csp-violation", body: {} })),
    ],
    ["/v1/frame-diag", "text/plain", "not json"],
    ["/v1/frame-diag", "application/json", JSON.stringify({ ...diag, framed: "yes" })],
    ["/v1/frame-diag", "application/json", JSON.stringify({ ...diag, timestamp: "invalid" })],
    [
      "/v1/frame-diag",
      "application/json",
      JSON.stringify({ ...diag, ancestorOrigins: Array(17).fill("") }),
    ],
  ])("rejects invalid payload for %s (%s): %s", async (url, contentType, body) => {
    const res = await post(url, body, contentType);
    expect(res.statusCode).toBe(400);
    expect(reports("csp_violation")).toHaveLength(0);
    expect(reports("frame_diag")).toHaveLength(0);
  });

  it.each([
    ["/v1/csp-report", "application/csp-report", legacy],
    ["/v1/frame-diag", "text/plain", diag],
  ] as const)("rate-limits %s per IP", async (url, contentType, body) => {
    for (let i = 0; i < 20; i++) {
      expect((await post(url, body, contentType)).statusCode).toBe(204);
    }
    const limited = await post(url, body, contentType, { "x-forwarded-for": "198.51.100.200" });
    if (!ctx.config.trustProxy) {
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBeDefined();
    }
    expect((await post(url, body, contentType)).statusCode).toBe(429);
    expect((await post(url, body, contentType, {}, "198.51.100.1")).statusCode).toBe(204);
  });

  it.each(["/v1/csp-report", "/v1/frame-diag"])(
    "allows credential-free CORS only for diagnostics: %s",
    async (url) => {
      const preflight = await ctx.app.inject({
        method: "OPTIONS",
        url,
        headers: {
          origin: "https://mobile.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe("*");
      expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(String(preflight.headers["access-control-allow-headers"]).toLowerCase()).toContain(
        "content-type",
      );

      const res =
        url === "/v1/csp-report"
          ? await post(url, legacy, "application/csp-report", { origin: "https://mobile.example" })
          : await post(url, diag, "text/plain", { origin: "https://mobile.example" });
      expect(res.statusCode).toBe(204);
      expect(res.headers["access-control-allow-origin"]).toBe("*");

      const unrelated = await ctx.app.inject({
        method: "GET",
        url: "/healthz",
        headers: { origin: "https://mobile.example" },
      });
      expect(unrelated.headers["access-control-allow-origin"]).toBeUndefined();
    },
  );

  it("does not add diagnostic content types to other routes", async () => {
    const res = await post("/v1/auth/challenge", {}, "application/csp-report");
    expect(res.statusCode).not.toBe(204);
    expect(reports("csp_violation")).toHaveLength(0);
  });
});
