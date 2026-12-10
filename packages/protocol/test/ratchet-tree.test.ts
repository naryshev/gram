import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MAX_BLOB_MLS,
  RATCHET_TREE_REFERENCE_BYTES,
  classifyRatchetTree,
  encodeBase64Url,
  encodeRatchetTreeReference,
  type RatchetTreeField,
} from "../src/index.js";

function fromHex(value: string): Uint8Array {
  if (value.length === 0) return new Uint8Array();
  const pairs = value.match(/../g);
  if (!pairs || pairs.length * 2 !== value.length) throw new Error("bad hex");
  return Uint8Array.from(pairs.map((pair) => Number.parseInt(pair, 16)));
}

const digest = new Uint8Array(32);
for (let i = 0; i < digest.length; i++) digest[i] = i + 1;
const blobId = encodeBase64Url(new Uint8Array(16).fill(9));

describe("Welcome ratchetTree field", () => {
  it("accepts only the exact 59-byte reference", () => {
    const exact = encodeRatchetTreeReference({ sha256: digest, size: 100, blobId });
    expect(exact.length).toBe(RATCHET_TREE_REFERENCE_BYTES);
    expect(exact[0]).toBe(0x01);
    const classified = classifyRatchetTree(exact);
    expect(classified?.form).toBe("reference");
    if (classified?.form !== "reference") return;
    expect(classified.size).toBe(100);
    expect(classified.blobId).toBe(blobId);
    expect(classified.sha256).toEqual(digest);

    const atCap = encodeRatchetTreeReference({ sha256: digest, size: MAX_BLOB_MLS, blobId });
    expect(classifyRatchetTree(atCap)?.form).toBe("reference");
    const over = encodeRatchetTreeReference({ sha256: digest, size: MAX_BLOB_MLS + 1, blobId });
    expect(classifyRatchetTree(over)?.form).toBe("invalid");
  });

  it("matches the committed near-miss vectors", () => {
    const vectors = JSON.parse(
      readFileSync(new URL("../vectors/ratchet-tree.json", import.meta.url), "utf8"),
    ) as {
      cases: { name: string; hex: string; expect: RatchetTreeField["form"] }[];
    };
    expect(vectors.cases.length).toBeGreaterThanOrEqual(8);
    for (const item of vectors.cases) {
      const bytes = fromHex(item.hex);
      expect(classifyRatchetTree(bytes)?.form, item.name).toBe(item.expect);
    }
  });

  it("treats a leading 0x01 of the wrong shape as an inline TLS tree", () => {
    const exact = encodeRatchetTreeReference({ sha256: digest, size: 100, blobId });
    const short = exact.subarray(0, exact.length - 1);
    const extra = new Uint8Array(exact.length + 1);
    extra.set(exact);
    extra[exact.length] = 0x00;
    const badAlphabet = new Uint8Array(exact);
    badAlphabet[58] = "+".charCodeAt(0);
    const sizeZero = new Uint8Array(exact);
    sizeZero[33] = 0;
    sizeZero[34] = 0;
    sizeZero[35] = 0;
    sizeZero[36] = 0;
    const three = Uint8Array.of(0x01, 0x00, 0xff);

    expect(classifyRatchetTree(short)?.form).toBe("tls");
    expect(classifyRatchetTree(extra)?.form).toBe("tls");
    expect(classifyRatchetTree(badAlphabet)?.form).toBe("tls");
    expect(classifyRatchetTree(sizeZero)?.form).toBe("tls");
    expect(classifyRatchetTree(three)?.form).toBe("tls");
    expect(classifyRatchetTree(new Uint8Array())?.form).toBe("tls");
    expect(classifyRatchetTree(Uint8Array.of(0x42, 0x02, 0x19))?.form).toBe("tls");
    expect(classifyRatchetTree(Uint8Array.of(0x48))?.form).toBe("tls");
    expect(classifyRatchetTree(Uint8Array.of(0x80, 0x02, 0x16, 0x2f))?.form).toBe("tls");
  });
});
