import { describe, expect, it, vi } from "vitest";
import {
  FRAME_ANCESTORS_NONE,
  dappIdFromRequest,
  frameAncestorsDirective,
  parseEmbedOriginsBody,
  resolveEmbedFrameAncestors,
} from "../../embed-chat-csp.js";

const approved = {
  dappId: "hashpop",
  status: "approved" as const,
  origins: ["https://hashpop.example"],
  updatedAt: "2027-01-02T00:00:00Z",
};

describe("embed chat frame-ancestors", () => {
  it("fails closed when the flag is off, the app is unknown, or the list is empty", async () => {
    const fetchImpl = vi.fn();
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"),
        enabled: false,
        apiBase: "https://api.example",
        fetchImpl,
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);
    expect(fetchImpl).not.toHaveBeenCalled();

    await expect(
      resolveEmbedFrameAncestors({
        url: new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: async () => new Response("nope", { status: 404 }),
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);

    await expect(
      resolveEmbedFrameAncestors({
        url: new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: async () => {
          throw new Error("offline");
        },
      }),
    ).resolves.toBe(FRAME_ANCESTORS_NONE);

    expect(parseEmbedOriginsBody({ ...approved, origins: [] }, "hashpop")).toBeNull();
    expect(frameAncestorsDirective([])).toBe(FRAME_ANCESTORS_NONE);
    expect(frameAncestorsDirective(["*"])).toBe(FRAME_ANCESTORS_NONE);
  });

  it("allows only exact https origins from an approved registry body", async () => {
    expect(parseEmbedOriginsBody(approved, "hashpop")).toEqual(["https://hashpop.example"]);
    expect(parseEmbedOriginsBody({ ...approved, origins: ["https://hashpop.example/path"] }, "hashpop")).toBeNull();
    expect(parseEmbedOriginsBody({ ...approved, extra: true }, "hashpop")).toBeNull();
    await expect(
      resolveEmbedFrameAncestors({
        url: new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"),
        enabled: true,
        apiBase: "https://api.example",
        fetchImpl: async () => Response.json(approved),
      }),
    ).resolves.toBe("frame-ancestors https://hashpop.example");
  });

  it("rejects URLs that carry anything besides app and v=1", () => {
    expect(dappIdFromRequest(new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1"))).toBe(
      "hashpop",
    );
    expect(
      dappIdFromRequest(new URL("https://app.usegram.app/embed/chat?app=hashpop&v=1&peer=0.0.1")),
    ).toBeNull();
    expect(dappIdFromRequest(new URL("https://app.usegram.app/embed/chat?app=dapp_abc&v=1"))).toBeNull();
  });
});
