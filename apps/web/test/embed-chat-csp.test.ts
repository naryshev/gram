import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  FRAME_ANCESTORS_NONE,
  dappIdFromRequest,
  frameAncestorsDirective,
  isEmbedMiddlewareHost,
  isProductionDeploy,
  parseDevOrigins,
  parseEmbedOriginsBody,
  resolveEmbedFrameAncestors,
} from "../../embed-chat-csp.js";
import middleware, { config as middlewareConfig } from "../../middleware.js";

const APP = "dapp_0123456789abcdef0123456789abcdef";
const approved = {
  dappId: APP,
  status: "approved" as const,
  origins: ["https://hashpop.example"],
  updatedAt: "2027-01-02T00:00:00Z",
};

describe("embed chat frame-ancestors", () => {
  it.each([
    {
      name: "approved",
      enabled: true,
      status: 200,
      body: approved,
      expected: "frame-ancestors https://hashpop.example",
    },
    {
      name: "unknown",
      enabled: true,
      status: 404,
      body: { error: "not found" },
      expected: FRAME_ANCESTORS_NONE,
    },
    {
      name: "suspended",
      enabled: true,
      status: 404,
      body: { error: "not found" },
      expected: FRAME_ANCESTORS_NONE,
    },
    {
      name: "flag off",
      enabled: false,
      status: 200,
      body: approved,
      expected: FRAME_ANCESTORS_NONE,
    },
  ])("returns $expected for $name", async ({ enabled, status, body, expected }) => {
    const fetchImpl = vi.fn(async () =>
      status === 200 ? Response.json(body) : new Response(JSON.stringify(body), { status }),
    );
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled,
        apiBase: "https://api.example",
        fetchImpl,
      }),
    ).resolves.toBe(expected);
    if (!enabled) expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches with no-store and fails closed on timeout, empty lists, IPs, and wildcards", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.cache).toBe("no-store");
      throw new Error("offline");
    });
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
    expect(parseEmbedOriginsBody({ ...approved, origins: [] }, APP)).toBeNull();
    expect(parseEmbedOriginsBody({ ...approved, origins: ["https://127.0.0.1"] }, APP)).toBeNull();
    expect(frameAncestorsDirective([])).toBe(FRAME_ANCESTORS_NONE);
    expect(frameAncestorsDirective(["*"])).toBe(FRAME_ANCESTORS_NONE);
  });

  it("allows exactly the dev origin when the registry 404s", async () => {
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        devOrigins: ["http://127.0.0.1:5190"],
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
    ).resolves.toBe("frame-ancestors http://127.0.0.1:5190");
  });

  it("returns none when the registry 404s and no dev origins are set", async () => {
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
  });

  it("returns none for a production 404 even when dev origins are configured", async () => {
    const devOrigins = parseDevOrigins("http://127.0.0.1:5190", { VERCEL_ENV: "production" });
    expect(devOrigins).toEqual([]);
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        devOrigins,
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
  });

  it("allows only the dev origins when the registry errors", async () => {
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        devOrigins: ["http://127.0.0.1:5190"],
        fetchImpl: async () => {
          throw new Error("offline");
        },
      }),
    ).resolves.toBe("frame-ancestors http://127.0.0.1:5190");
  });

  it("ignores GRAM_EMBED_DEV_ORIGINS on production deploys", () => {
    expect(parseDevOrigins("http://127.0.0.1:5199", { VERCEL_ENV: "production" })).toEqual([]);
    expect(parseDevOrigins("http://127.0.0.1:5199", { NODE_ENV: "production" })).toEqual([]);
    expect(parseDevOrigins("http://127.0.0.1:5199", {})).toEqual([]);
    expect(isProductionDeploy({})).toBe(true);
    expect(isProductionDeploy({ NODE_ENV: "development" })).toBe(false);
    expect(parseDevOrigins("http://127.0.0.1:5199", { VERCEL_ENV: "preview" })).toEqual([
      "http://127.0.0.1:5199",
    ]);
    expect(parseDevOrigins("https://hashpop.example", { VERCEL_ENV: "preview" })).toEqual([]);
    expect(
      parseDevOrigins(
        Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:${5100 + i}`).join(","),
        { NODE_ENV: "development" },
      ),
    ).toEqual([]);
  });

  it("does not use the 404 fallback for a 200 response that is not approved", async () => {
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        devOrigins: ["http://127.0.0.1:5190"],
        fetchImpl: async () =>
          Response.json({
            dappId: APP,
            status: "suspended",
            origins: ["https://hashpop.example"],
            updatedAt: "2027-01-02T00:00:00Z",
          }),
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
  });

  it("keeps the 404 fallback behind the flag and dappId checks", async () => {
    const fetchImpl = vi.fn(async () => new Response("missing", { status: 404 }));
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: false,
        apiBase: "https://api.example",
        devOrigins: ["http://127.0.0.1:5190"],
        fetchImpl,
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"),
        enabled: true,
        apiBase: "https://api.example",
        devOrigins: ["http://127.0.0.1:5190"],
        fetchImpl,
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows only exact https origins from an approved registry body", () => {
    expect(parseEmbedOriginsBody(approved, APP)).toEqual(["https://hashpop.example"]);
    expect(parseEmbedOriginsBody({ ...approved, origins: ["https://hashpop.example/path"] }, APP)).toBeNull();
    expect(parseEmbedOriginsBody({ ...approved, extra: true }, APP)).toBeNull();
  });

  it("rejects URLs that carry anything besides a registry dappId and v=1", () => {
    expect(dappIdFromRequest(new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`))).toBe(APP);
    expect(
      dappIdFromRequest(new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1&peer=0.0.1`)),
    ).toBeNull();
    expect(dappIdFromRequest(new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"))).toBeNull();
  });
});

describe("embed chat middleware headers", () => {
  it("matches the proxy matcher and acts only on app and preview hosts", async () => {
    const vercel = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../vercel.json"), "utf8"),
    ) as { proxy: { entrypoint: string; matcher?: string[] } };
    expect(vercel.proxy.entrypoint).toBe("middleware.ts");
    expect(vercel.proxy.matcher).toBeUndefined();
    expect(middlewareConfig.matcher).toEqual([
      "/embed/chat",
      "/embed/chat/",
      "/embed-chat.html",
      "/embed-chat.html/",
    ]);
    expect(isEmbedMiddlewareHost("app.usegram.app")).toBe(true);
    expect(isEmbedMiddlewareHost("gram-preview.vercel.app")).toBe(true);
    expect(isEmbedMiddlewareHost("usegram.app")).toBe(false);

    const previous = process.env.MESSAGING_APPS_ENABLED;
    process.env.MESSAGING_APPS_ENABLED = "1";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        dappId: APP,
        status: "approved",
        origins: ["https://hashpop.example"],
        updatedAt: "2027-01-02T00:00:00Z",
      }),
    );
    const allowed = await middleware(
      new Request(`https://app.usegram.app/embed/chat?app=${APP}&v=1`, {
        headers: { host: "app.usegram.app" },
      }),
    );
    expect(allowed.headers.get("content-security-policy")).toContain(
      "frame-ancestors https://hashpop.example",
    );
    expect(allowed.headers.get("strict-transport-security")).toContain("max-age=63072000");
    expect(allowed.headers.get("permissions-policy")).toContain("camera=()");
    expect(allowed.headers.get("reporting-endpoints")).toContain("csp-endpoint=");
    expect(allowed.headers.get("content-security-policy")).toContain("report-to csp-endpoint");
    expect(allowed.headers.get("x-frame-options")).toBeNull();

    const landing = await middleware(
      new Request(`https://usegram.app/embed/chat?app=${APP}&v=1`, {
        headers: { host: "usegram.app" },
      }),
    );
    expect(landing.headers.get("content-security-policy")).toBeNull();
    fetchSpy.mockRestore();
    if (previous === undefined) delete process.env.MESSAGING_APPS_ENABLED;
    else process.env.MESSAGING_APPS_ENABLED = previous;
  });
});
