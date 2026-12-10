import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_BLOB_MLS,
  classifyRatchetTree,
  decodeBase64Url,
  decodeWelcomeBody,
  encodeRatchetTreeReference,
  encodeWelcomeBody,
} from "../src/index.js";

describe("Q10 probe cases", () => {
  it("rejects non-canonical blob ids, oversize references, and keeps a subarray view", () => {
    const digest = new Uint8Array(32).fill(7);
    const ref = encodeRatchetTreeReference({
      sha256: digest,
      size: 100,
      blobId: "CQkJCQkJCQkJCQkJCQkJCQ",
    });
    const nonCanon = new Uint8Array(ref);
    nonCanon[58] = "R".charCodeAt(0);
    expect(decodeBase64Url("CQkJCQkJCQkJCQkJCQkJCR")).toBeNull();
    expect(classifyRatchetTree(nonCanon)?.form).toBe("tls");
    const over = new Uint8Array(ref);
    over[33] = 0x00;
    over[34] = 0x80;
    over[35] = 0x00;
    over[36] = 0x01;
    expect(classifyRatchetTree(over)?.form).toBe("invalid");
    expect(over[34]! * 0x10000 + 1).toBe(MAX_BLOB_MLS + 1);
    const huge = new Uint8Array(ref);
    huge.fill(0xff, 33, 37);
    expect(classifyRatchetTree(huge)?.form).toBe("invalid");
    const holder = new Uint8Array(100);
    holder.set(ref, 20);
    expect(classifyRatchetTree(holder.subarray(20, 79))?.form).toBe("reference");
    const body = encodeWelcomeBody({
      topicId: "0.0.123",
      welcome: Uint8Array.of(0, 1, 0, 5, 1, 2, 3),
      ratchetTree: ref,
    });
    expect(classifyRatchetTree(decodeWelcomeBody(body)!.ratchetTree)?.form).toBe("reference");
  });

  it("matches the committed ts-mls trees", () => {
    const dir = new URL("../../crypto/vectors/ratchet-trees/", import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL("manifest.json", dir), "utf8")) as {
      trees: { leaves: number; file: string; bytes: number; firstByte: number; sha256: string }[];
    };
    for (const tree of manifest.trees) {
      const bytes = new Uint8Array(readFileSync(new URL(tree.file, dir)));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(tree.sha256);
      expect(bytes.length).toBe(tree.bytes);
      expect(bytes[0]).toBe(tree.firstByte);
      expect(classifyRatchetTree(bytes)?.form).toBe("tls");
    }
  });
});
