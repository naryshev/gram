import { describe, expect, it, vi } from "vitest";
import {
  FRAME_ANCESTORS_NONE,
  dappIdFromRequest,
  frameAncestorsDirective,
  parseDevOrigins,
  parseEmbedOriginsBody,
  resolveEmbedFrameAncestors,
} from "../../embed-chat-csp.js";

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
    expect(parseDevOrigins("http://127.0.0.1:5199", { VERCEL_ENV: "preview" })).toEqual([
      "http://127.0.0.1:5199",
    ]);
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
