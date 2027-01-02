import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DIAGNOSTICS_SUNSET, resetDiagnosticsLogLimitForTests } from "../src/routes/diagnostics.js";
import { setupApi } from "./helpers.js";

const legacy = {
  "csp-report": {
    "document-uri": "https://app.usegram.app/",
    referrer: "https://mobile.example",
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
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-15T00:00:00Z"));
    resetDiagnosticsLogLimitForTests();
    ip = "192.0.2." + String(ipCounter++);
    logs = vi.spyOn(ctx.app.log, "info");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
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
        violatedDirective: "frame-ancestors",
        blockedUri: "https://app.usegram.app",
        documentUri: "https://app.usegram.app",
        referrer: "https://mobile.example",
        sourceFile: "https://mobile.example",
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
        sourceFile: "https://mobile.example",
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
      documentUri: "https://app.usegram.app",
      referrer: "https://mobile.example",
      sourceFile: "https://mobile.example",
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
          "blocked-uri": "https://example.com/" + long,
          "document-uri": "https://example.com/" + long,
          referrer: "https://example.com/" + long,
          "source-file": "https://example.com/" + long,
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
      expect(reports("csp_violation")[0]?.[field]).toBe(
        field === "userAgent" ? "x".repeat(512) : field.includes("Directive") ? "" : "https://example.com",
      );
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

  it.each(["legacy", "reporting"])(
    "logs only origins and CSP keywords for %s reports",
    async (format) => {
      const invite =
        "https://app.usegram.app/i/SECRET-INVITE-CODE?query=SECRET-QUERY#SECRET-FRAGMENT";
      const legacyReport = format === "legacy";
      const res = legacyReport
        ? await post(
            "/v1/csp-report",
            {
              "csp-report": {
                "document-uri": invite,
                "blocked-uri":
                  "capacitor://user:password@localhost:8443/i/SECRET-INVITE-CODE?q=1#x",
                referrer: "https://mobile.example/chats/SECRET-INVITE-CODE?q=1#x",
                "source-file": "https://mobile.example:444/assets/SECRET-INVITE-CODE.js#x",
              },
            },
            "application/csp-report",
          )
        : await post(
            "/v1/csp-report",
            [
              {
                type: "csp-violation",
                url: invite,
                body: {
                  documentURL: invite,
                  blockedURL: "capacitor://user:password@localhost:8443/i/SECRET-INVITE-CODE?q=1#x",
                  referrer: "https://mobile.example/chats/SECRET-INVITE-CODE?q=1#x",
                  sourceFile: "https://mobile.example:444/assets/SECRET-INVITE-CODE.js#x",
                },
              },
              { type: "csp-violation", url: invite, body: {} },
            ],
            "application/reports+json",
          );
      expect(res.statusCode).toBe(204);
      expect(reports("csp_violation")[0]).toMatchObject({
        documentUri: "https://app.usegram.app",
        blockedUri: "capacitor://localhost:8443",
        referrer: "https://mobile.example",
        sourceFile: "https://mobile.example:444",
      });
      if (!legacyReport) {
        expect(reports("csp_violation")[1]?.documentUri).toBe("https://app.usegram.app");
      }
      const output = JSON.stringify(reports("csp_violation"));
      expect(output).not.toContain("SECRET");
      expect(output).not.toContain("password");
      expect(output).not.toContain("/i/");
    },
  );

  it.each([
    ["inline", "inline"],
    ["eval", "eval"],
    ["self", "self"],
    ["about:blank", "about:blank"],
    ["capacitor://localhost/private", "capacitor://localhost"],
    ["data:text/plain,SECRET-DATA", "data:"],
    ["blob:https://app.usegram.app/SECRET-BLOB", "https://app.usegram.app"],
    ["/i/SECRET-INVITE-CODE", ""],
    ["unrecognized SECRET value", ""],
  ])("normalizes diagnostic URL value %s", async (input, expected) => {
    expect(
      (
        await post(
          "/v1/csp-report",
          {
            "csp-report": {
              "document-uri": input,
              "blocked-uri": input,
              referrer: input,
              "source-file": input,
            },
          },
          "application/csp-report",
        )
      ).statusCode,
    ).toBe(204);
    expect(reports("csp_violation")[0]).toMatchObject({
      documentUri: expected,
      blockedUri: expected,
      referrer: expected,
      sourceFile: expected,
    });
    expect(
      (
        await post(
          "/v1/frame-diag",
          { ...diag, ancestorOrigins: [input], referrerOrigin: input },
          "text/plain",
        )
      ).statusCode,
    ).toBe(204);
    expect(reports("frame_diag")[0]).toMatchObject({
      ancestorOrigins: [expected],
      referrerOrigin: expected,
    });
  });

  it("strips control characters from logged fields", async () => {
    const dirty = "ab\u0000c\n\r\t\u001b\u007f\u0085d";
    expect(dirty).toContain("\u0000");
    await post(
      "/v1/csp-report",
      {
        "csp-report": {
          "effective-directive": dirty,
          "violated-directive": dirty,
          "blocked-uri": "in\u0000line",
          "document-uri": "https://app.use\u0000gram.app/i/SECRET-INVITE-CODE",
        },
      },
      "application/csp-report",
    );
    expect(reports("csp_violation")[0]).toMatchObject({
      effectiveDirective: "",
      violatedDirective: "",
      blockedUri: "inline",
      documentUri: "https://app.usegram.app",
    });

    await post("/v1/frame-diag", { ...diag, userAgent: dirty }, "text/plain");
    expect(reports("frame_diag")[0]?.userAgent).toBe("abcd");
  });

  it("caps logged events across both endpoints with a refilling token bucket", async () => {
    const batch = Array.from({ length: 20 }, () => ({ type: "csp-violation", body: {} }));
    for (let i = 0; i < 5; i++) {
      expect((await post("/v1/csp-report", batch, "application/reports+json")).statusCode).toBe(
        204,
      );
    }
    for (let i = 0; i < 19; i++) {
      expect((await post("/v1/frame-diag", diag, "text/plain")).statusCode).toBe(204);
    }
    expect(reports("csp_violation")).toHaveLength(100);
    expect(reports("frame_diag")).toHaveLength(19);

    const otherIp = "198.51.100.55";
    expect(
      (await post("/v1/csp-report", batch.slice(0, 3), "application/reports+json", {}, otherIp))
        .statusCode,
    ).toBe(204);
    expect(reports("csp_violation")).toHaveLength(101);

    const droppedCsp = await post("/v1/csp-report", legacy, "application/csp-report", {}, otherIp);
    const droppedDiag = await post("/v1/frame-diag", diag, "text/plain", {}, otherIp);
    for (const res of [droppedCsp, droppedDiag]) {
      expect(res.statusCode).toBe(204);
      expect(res.body).toBe("");
    }
    expect(reports("csp_violation")).toHaveLength(101);
    expect(reports("frame_diag")).toHaveLength(19);

    // Per-IP limiting remains active even when the global bucket is empty.
    expect((await post("/v1/frame-diag", diag, "text/plain")).statusCode).toBe(204);
    expect((await post("/v1/frame-diag", diag, "text/plain")).statusCode).toBe(429);

    vi.setSystemTime(Date.now() + 1000);
    await post("/v1/frame-diag", diag, "text/plain", {}, "198.51.100.56");
    await post("/v1/csp-report", legacy, "application/csp-report", {}, "198.51.100.56");
    await post("/v1/frame-diag", diag, "text/plain", {}, "198.51.100.56");
    expect(reports("frame_diag")).toHaveLength(20);
    expect(reports("csp_violation")).toHaveLength(102);

    vi.setSystemTime(Date.now() + 60_000);
    for (let i = 0; i < 7; i++) {
      await post(
        "/v1/csp-report",
        batch,
        "application/reports+json",
        {},
        "198.51.100." + String(60 + i),
      );
    }
    expect(reports("csp_violation")).toHaveLength(222);
  });

  it("returns 404 from both endpoints after the diagnostic sunset", async () => {
    expect(DIAGNOSTICS_SUNSET).toBe("2027-01-31T00:00:00Z");
    const sunset = Date.parse(DIAGNOSTICS_SUNSET);
    vi.setSystemTime(sunset - 1);
    expect((await post("/v1/csp-report", legacy, "application/csp-report")).statusCode).toBe(204);
    expect((await post("/v1/frame-diag", diag, "text/plain")).statusCode).toBe(204);
    logs.mockClear();

    for (const time of [sunset, sunset + 24 * 60 * 60 * 1000]) {
      vi.setSystemTime(time);
      for (const url of ["/v1/csp-report", "/v1/frame-diag"]) {
        const body = url === "/v1/csp-report" ? legacy : diag;
        const type = url === "/v1/csp-report" ? "application/csp-report" : "text/plain";
        expect((await post(url, body, type)).statusCode).toBe(404);
        expect((await post(url + "?x=1", "{", type)).statusCode).toBe(404);
        const preflight = await ctx.app.inject({
          method: "OPTIONS",
          url,
          headers: {
            origin: "https://app.usegram.app",
            "access-control-request-method": "POST",
          },
        });
        expect(preflight.statusCode).toBe(404);
      }
    }
    expect(reports("csp_violation")).toHaveLength(0);
    expect(reports("frame_diag")).toHaveLength(0);
    expect((await ctx.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
  });

  it("strips bidi and line separators and allowlists directive names", async () => {
    const dirty = "frame-ancestors\u2028\u202e\u2066\u200e\u200f\u061c";
    await post(
      "/v1/csp-report",
      {
        "csp-report": {
          "effective-directive": "script-src",
          "violated-directive": "frame-ancestors https://wallet.hashpack.app",
          "blocked-uri": "inline",
        },
      },
      "application/csp-report",
      { "user-agent": "ua\u2029x\u202ay" },
    );
    expect(reports("csp_violation")[0]).toMatchObject({
      effectiveDirective: "script-src",
      violatedDirective: "frame-ancestors",
      userAgent: "uaxy",
    });
    await post(
      "/v1/csp-report",
      {
        "csp-report": {
          "effective-directive": "https://app.usegram.app/i/SECRET-INVITE-CODE",
          "violated-directive": dirty,
        },
      },
      "application/csp-report",
    );
    expect(reports("csp_violation")[1]).toMatchObject({
      effectiveDirective: "",
      violatedDirective: "frame-ancestors",
    });
    expect(JSON.stringify(reports("csp_violation"))).not.toContain("SECRET");
  });

  it("does not add diagnostic content types to other routes", async () => {
    const res = await post("/v1/auth/challenge", {}, "application/csp-report");
    expect(res.statusCode).not.toBe(204);
    expect(reports("csp_violation")).toHaveLength(0);
  });
});
