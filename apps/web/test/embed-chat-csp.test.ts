import { describe, expect, it, vi } from "vitest";
import {
  FRAME_ANCESTORS_NONE,
  dappIdFromRequest,
  frameAncestorsDirective,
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

  it("fails closed on fetch errors, empty lists, and wildcards", async () => {
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL(`https://app.usegram.app/embed/chat?app=${APP}&v=1`),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: async () => {
          throw new Error("offline");
        },
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
    expect(parseEmbedOriginsBody({ ...approved, origins: [] }, APP)).toBeNull();
    expect(frameAncestorsDirective([])).toBe(FRAME_ANCESTORS_NONE);
    expect(frameAncestorsDirective(["*"])).toBe(FRAME_ANCESTORS_NONE);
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
