import { describe, expect, it } from "vitest";
import {
  detectEmbeddingOrigin,
  displayedEmbeddingLabel,
  embeddingOriginLabel,
  unidentifiedParent,
} from "../src/embed/parent-origin.js";

function framedWindow(ancestors: string[], referrer = ""): Window {
  return {
    top: {},
    self: {},
    location: { ancestorOrigins: ancestors },
    document: { referrer },
  } as unknown as Window;
}

describe("embedding origin detection", () => {
  it("uses a real outer https origin when the immediate parent is opaque", () => {
    const origin = detectEmbeddingOrigin(framedWindow(["null", "https://evil.example"]));
    expect(origin).toBe("https://evil.example");
    expect(embeddingOriginLabel(origin)).toBe("https://evil.example");
    expect(unidentifiedParent(origin)).toBe(false);
  });

  it("does not invent an about:// origin from an opaque referrer", () => {
    const origin = detectEmbeddingOrigin(framedWindow(["null"], "about:srcdoc"));
    expect(origin).toBeNull();
    expect(embeddingOriginLabel(origin)).toBe("unknown app");
  });

  it("ignores an about referrer host", () => {
    expect(detectEmbeddingOrigin(framedWindow([], "about:blank"))).toBeNull();
  });

  it("keeps the outer https label when the pinned answer is opaque null", () => {
    expect(displayedEmbeddingLabel("null", "https://evil.example")).toBe("https://evil.example");
    expect(displayedEmbeddingLabel("https://wallet.example", "https://evil.example")).toBe(
      "https://wallet.example",
    );
  });
});
